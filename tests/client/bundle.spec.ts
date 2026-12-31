import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import vm from 'node:vm'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { TASK_LOCALE_NS, TASK_PANEL_ID } from '../../src/shared/protocol.ts'
import { SidebarBadge } from '../../src/client/workspace/SidebarBadge.tsx'
import { en, zh } from '../../src/client/locales.ts'

const ROOT = resolve(import.meta.dirname, '../..')

interface RegisteredClientModule {
  id: string
  factory: (req: (specifier: string) => unknown) => {
    inject?: string[]
    apply?: (ctx: unknown) => void
  }
  meta?: () => { stylesheets?: Record<string, { text: () => string }> }
}

describe('oh-my-task package & built Host/Client bundles', () => {
  it('declares valid DSH bundle, client entry, peers, and bilingual metadata', () => {
    const manifest = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as {
      name: string
      engines?: { dsh?: string }
      dsh?: { bundle?: { patch?: string }; client?: { platform?: string; inject?: string[] } }
      peerDependencies?: Record<string, string>
    }
    expect(manifest.name).toBe('oh-my-task')
    expect(manifest.engines?.dsh).toBe('>=0.2.0-0 <1.0.0')
    expect(manifest.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    expect(manifest.dsh?.client?.platform).toBe('web')
    expect(manifest.peerDependencies).toMatchObject({
      '@deepseek-ai/cordis': expect.any(String),
      '@deepseek-ai/schemastery': expect.any(String),
      '@deepseek-ai/dsh-agent': expect.any(String),
      '@deepseek-ai/dsh-error': expect.any(String),
      '@deepseek-ai/dsh-tools': expect.any(String),
      '@deepseek-ai/dsh-session': expect.any(String),
    })

    expect(existsSync(resolve(ROOT, 'cordis.patch.yml'))).toBe(true)
    expect(existsSync(resolve(ROOT, 'icon.svg'))).toBe(true)
    expect(existsSync(resolve(ROOT, 'lib/index.js'))).toBe(true)
    expect(existsSync(resolve(ROOT, 'lib/client.js'))).toBe(true)

    const enMeta = JSON.parse(readFileSync(resolve(ROOT, 'locale/en.json'), 'utf8')) as { meta?: { title?: string } }
    const zhMeta = JSON.parse(readFileSync(resolve(ROOT, 'locale/zh.json'), 'utf8')) as { meta?: { title?: string } }
    expect(enMeta.meta?.title).toBe('Tasks')
    expect(zhMeta.meta?.title).toBe('任务交办')

    // Ensure zh and en locale dictionaries stay key-aligned.
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
  })

  it('activates the built Host ESM bundle in native Node and cleans up on dispose', () => {
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict'
      import { mkdtemp, rm } from 'node:fs/promises'
      import { tmpdir } from 'node:os'
      import { join } from 'node:path'
      import { Context } from '@deepseek-ai/cordis'
      import * as plugin from './lib/index.js'
      assert.equal(plugin.name, 'oh-my-task')
      const home = await mkdtemp(join(tmpdir(), 'omt-built-host-'))
      process.env.DSH_HOME = home
      const routes = new Set()
      const host = new Context()
      host.provide('connection', {
        fetch: {
          register(def) {
            routes.add(def.path)
            return () => routes.delete(def.path)
          },
        },
      })
      try {
        await host.plugin(plugin)
        assert.ok(routes.has('/api/oh-my-task/rpc'))
        assert.ok(routes.has('/api/oh-my-task/events'))
        assert.ok(routes.has('/api/oh-my-task/export'))
      } finally {
        await host.fiber.dispose()
        assert.equal(routes.size, 0)
        await rm(home, { recursive: true, force: true })
      }
    `], { cwd: ROOT, stdio: 'pipe' })
  })

  it('loads built lib/client.js into DSH __ModuleLoader__ and registers all UI slots', () => {
    const bundleCode = readFileSync(resolve(ROOT, 'lib/client.js'), 'utf8')
    let registered: RegisteredClientModule | undefined

    const sandbox: Record<string, unknown> = {
      console,
      setTimeout,
      clearTimeout,
      AbortController,
      URL,
      Blob,
      TextDecoder,
      fetch: async () => new Response(JSON.stringify({ ok: true, value: { overdue: 0, dueToday: 0, needsClarification: 0, badgeTotal: 0, tracking: 0, blocked: 0, onHold: 0, completed: 0, cancelled: 0, ballInMyCourt: 0, waitingOnOthers: 0 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
      window: {
        __ModuleLoader__: {
          load(mod: RegisteredClientModule) {
            registered = mod
          },
        },
      },
    }

    vm.runInNewContext(bundleCode, sandbox)
    expect(registered).toBeDefined()
    expect(registered!.id).toBe('oh-my-task')
    const styles = registered!.meta?.().stylesheets ?? {}
    expect(Object.keys(styles).length).toBeGreaterThan(0)

    const clientExports = registered!.factory((specifier: string) => {
      if (specifier === 'react') return React
      if (specifier === 'react/jsx-runtime') return { jsx: React.createElement, jsxs: React.createElement, Fragment: React.Fragment }
      if (specifier === 'zod') return { z }
      if (specifier === '@deepseek-ai/dsh-client-store') return { createSnapshotStore }
      return {}
    })

    expect(clientExports.inject).toEqual(['slots', 'locale', 'connection'])
    expect(typeof clientExports.apply).toBe('function')

    const registeredSlots: string[] = []
    const disposers: (() => void)[] = []
    const mockCtx = {
      effect(fn: () => (() => void) | void) {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
      on() {},
      get() {
        return undefined
      },
      locale: {
        register() {
          return () => {}
        },
        bind() {
          return (key: string) => key
        },
      },
      slots: {
        inject(_name: string, fn: () => (() => void) | void) {
          return fn()
        },
        register(def: { readonly name: string; readonly key?: string; readonly id?: string }) {
          registeredSlots.push(`${def.name}:${def.key ?? def.id ?? ''}`)
          return () => {}
        },
      },
    }

    clientExports.apply!(mockCtx)
    expect(registeredSlots).toContain(`main:${TASK_PANEL_ID}`)
    expect(registeredSlots).toContain(`sidebar.panellist:${TASK_PANEL_ID}`)
    expect(registeredSlots).toContain(`sidebar.panellist.trailing:${TASK_PANEL_ID}`)
    expect(registeredSlots).toContain(`plugins.bundle.config:${TASK_PANEL_ID}`)
    expect(registeredSlots).toContain('tool.call.toolview:task_create')
    expect(registeredSlots).toContain('tool.call.toolview:task_checkin')
    expect(registeredSlots).toContain('tool.call.toolview:task_delete')
    expect(registeredSlots).toContain('oh-my-task.ai.sidebar:')
    expect(registeredSlots).toContain('oh-my-task.ai.conversation:')

    for (const d of disposers) d()
  })

  it('renders SidebarBadge cleanly via SSR in expanded and collapsed rail modes', () => {
    const wideHtml = renderToStaticMarkup(
      React.createElement(SidebarBadge as never, {
        wide: true,
        active: false,
        useCounts: (sel: (c: { overdue: number; badgeTotal: number }) => unknown) => sel({ overdue: 2, badgeTotal: 5 }),
        t: (key: string, params?: Record<string, unknown>) => `${TASK_LOCALE_NS}:${key}:${params?.count ?? ''}`,
      }),
    )
    expect(wideHtml).toContain('>5<')
    expect(wideHtml).toContain('sidebarBadgeAria:5')

    const compactHtml = renderToStaticMarkup(
      React.createElement(SidebarBadge as never, {
        wide: false,
        active: false,
        useCounts: (sel: (c: { overdue: number; badgeTotal: number }) => unknown) => sel({ overdue: 2, badgeTotal: 5 }),
        t: (key: string, params?: Record<string, unknown>) => `${TASK_LOCALE_NS}:${key}:${params?.count ?? ''}`,
      }),
    )
    expect(compactHtml).not.toContain('>5<')
    expect(compactHtml).toContain('sidebarBadgeAria:5')
  })
})
