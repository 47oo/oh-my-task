import type { TaskStreamEvent } from '../shared/types.ts'

const encoder = new TextEncoder()

/**
 * In-process Server-Sent Events hub broadcasting live task, badge, and reminder updates
 * to connected Web and Desktop clients.
 */
export class TaskEventBus {
  private readonly clients = new Set<ReadableStreamDefaultController<Uint8Array>>()
  private closed = false
  private pingTimer: ReturnType<typeof setInterval> | undefined

  /**
   * Create a new SSE `Response` subscribed to this event bus.
   * @param signal - Optional HTTP request abort signal.
   * @returns Streaming `text/event-stream` response.
   */
  createResponse(signal?: AbortSignal): Response {
    if (this.closed) {
      return new Response('', { status: 503 })
    }
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined
    const cleanup = () => {
      if (controllerRef !== undefined) {
        this.clients.delete(controllerRef)
        controllerRef = undefined
      }
      this.stopPingIfIdle()
    }

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controllerRef = controller
        this.clients.add(controller)
        this.ensurePingTimer()
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'ping', ts: Date.now() })}\n\n`))
        } catch (_streamClosed) {
          cleanup()
        }
        if (signal !== undefined) {
          if (signal.aborted) {
            cleanup()
            try {
              controller.close()
            } catch (_alreadyClosed) {
              // Ignore closing an already-terminated stream controller.
            }
          } else {
            signal.addEventListener('abort', () => {
              cleanup()
              try {
                controller.close()
              } catch (_alreadyClosed) {
                // Ignore closing an already-terminated stream controller.
              }
            }, { once: true })
          }
        }
      },
      cancel: () => {
        cleanup()
      },
    })

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      },
    })
  }

  /**
   * Broadcast a domain event to every active SSE subscriber.
   * @param event - Typed stream payload.
   */
  emit(event: TaskStreamEvent): void {
    if (this.closed || this.clients.size === 0) return
    const chunk = encoder.encode(`data: ${JSON.stringify(event)}\n\n`)
    for (const client of [...this.clients]) {
      try {
        client.enqueue(chunk)
      } catch (_brokenSubscriber) {
        this.clients.delete(client)
      }
    }
    this.stopPingIfIdle()
  }

  /**
   * Close all active SSE streams and release the keepalive timer during Host shutdown.
   */
  close(): void {
    this.closed = true
    if (this.pingTimer !== undefined) {
      clearInterval(this.pingTimer)
      this.pingTimer = undefined
    }
    for (const client of [...this.clients]) {
      try {
        client.close()
      } catch (_alreadyClosed) {
        // Ignore controllers that were already closed by client disconnect.
      }
    }
    this.clients.clear()
  }

  private ensurePingTimer(): void {
    if (this.pingTimer !== undefined || this.closed) return
    this.pingTimer = setInterval(() => {
      this.emit({ type: 'ping', ts: Date.now() })
    }, 25_000)
    this.pingTimer.unref?.()
  }

  private stopPingIfIdle(): void {
    if (this.clients.size === 0 && this.pingTimer !== undefined) {
      clearInterval(this.pingTimer)
      this.pingTimer = undefined
    }
  }
}
