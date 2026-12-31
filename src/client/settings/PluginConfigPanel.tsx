import { useCallback, useEffect, useState } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { TaskSettingsSnapshot } from '../../shared/protocol.ts'
import type { TaskClientApi } from '../api.ts'
import type { NS } from '../locales.ts'
import css from './PluginConfigPanel.module.css'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    'plugins.bundle.config': {
      kind: 'keyed'
      scope: 'root'
      owner: { readonly view: 'summary' | 'page' }
    }
  }
}

export interface PluginConfigPanelInjected {
  readonly api: TaskClientApi
}

type PluginConfigPanelProps =
  PropsRuntime<'plugins.bundle.config'>
  & InjectFace<PluginConfigPanelInjected>
  & PropsLocale<typeof NS>

/**
 * Live plugin settings card mounted on DSH's `plugins.bundle.config` slot for `oh-my-task`.
 */
export function PluginConfigPanel({ api, t }: PluginConfigPanelProps) {
  const [snapshot, setSnapshot] = useState<TaskSettingsSnapshot | null>(null)
  const [storageDirDraft, setStorageDirDraft] = useState('')
  const [mainChatTools, setMainChatTools] = useState(true)
  const [dailyReminder, setDailyReminder] = useState(true)
  const [dailyReminderTime, setDailyReminderTime] = useState('09:00')
  const [dailyAiBriefing, setDailyAiBriefing] = useState(false)
  const [dailyAiBriefingTime, setDailyAiBriefingTime] = useState('09:00')
  const [pollSeconds, setPollSeconds] = useState('30')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [savedNotice, setSavedNotice] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const applySnapshot = useCallback((next: TaskSettingsSnapshot) => {
    setSnapshot(next)
    setStorageDirDraft(next.storageDir === next.defaults.storageDir ? '' : next.storageDir)
    setMainChatTools(next.mainChatToolsEnabled)
    setDailyReminder(next.dailyReminderEnabled)
    setDailyReminderTime(next.dailyReminderTime)
    setDailyAiBriefing(next.dailyAiBriefingEnabled)
    setDailyAiBriefingTime(next.dailyAiBriefingTime)
    setPollSeconds(String(next.reminderPollSeconds))
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setErrorMessage(null)
    void api.getSettings(controller.signal).then(
      (res) => {
        if (!controller.signal.aborted) {
          applySnapshot(res)
          setLoading(false)
        }
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setErrorMessage(t('settingsLoadError', { message: error instanceof Error ? error.message : String(error) }))
          setLoading(false)
        }
      },
    )
    return () => controller.abort()
  }, [api, applySnapshot, t])

  const handleSave = async () => {
    setSaving(true)
    setSavedNotice(false)
    setErrorMessage(null)
    try {
      const parsedPoll = Number.parseInt(pollSeconds, 10)
      const updated = await api.updateSettings({
        storageDir: storageDirDraft.trim() === '' ? null : storageDirDraft.trim(),
        mainChatToolsEnabled: mainChatTools,
        dailyReminderEnabled: dailyReminder,
        dailyReminderTime,
        dailyAiBriefingEnabled: dailyAiBriefing,
        dailyAiBriefingTime,
        reminderPollSeconds: Number.isFinite(parsedPoll) ? parsedPoll : 30,
      })
      applySnapshot(updated)
      setSavedNotice(true)
    } catch (error: unknown) {
      setErrorMessage(t('errorGeneric', { message: error instanceof Error ? error.message : String(error) }))
    } finally {
      setSaving(false)
    }
  }

  if (loading && snapshot === null) {
    return <div className={css.panel}>{t('toolRunning')}</div>
  }

  return (
    <div className={css.panel}>
      <div className={css.section}>
        <span className={css.label}>{t('settingsStorageDir')}</span>
        <div className={css.inputRow}>
          <input
            type="text"
            className={css.textInput}
            value={storageDirDraft}
            placeholder={snapshot?.defaults.storageDir ?? ''}
            onChange={e => setStorageDirDraft(e.target.value)}
          />
          <button
            type="button"
            className={css.btnGhost}
            onClick={() => setStorageDirDraft('')}
          >
            {t('settingsResetDefault')}
          </button>
        </div>
        <span className={css.hint}>
          {t('settingsStorageDirHint', { path: snapshot?.defaults.storageDir ?? '' })}
        </span>
      </div>

      <div className={css.section}>
        <label className={css.checkboxLabel}>
          <input
            type="checkbox"
            checked={mainChatTools}
            onChange={e => setMainChatTools(e.target.checked)}
          />
          <span>{t('settingsMainChatTools')}</span>
        </label>
        <span className={css.hint}>{t('settingsMainChatToolsHint')}</span>
      </div>

      <div className={css.section}>
        <div className={css.row}>
          <label className={css.checkboxLabel}>
            <input
              type="checkbox"
              checked={dailyReminder}
              onChange={e => setDailyReminder(e.target.checked)}
            />
            <span>{t('settingsDailyReminder')}</span>
          </label>
          <input
            type="time"
            className={css.timeInput}
            value={dailyReminderTime}
            disabled={!dailyReminder}
            onChange={e => setDailyReminderTime(e.target.value)}
          />
        </div>
        <span className={css.hint}>{t('settingsDailyReminderHint')}</span>
      </div>

      <div className={css.section}>
        <div className={css.row}>
          <label className={css.checkboxLabel}>
            <input
              type="checkbox"
              checked={dailyAiBriefing}
              onChange={e => setDailyAiBriefing(e.target.checked)}
            />
            <span>{t('settingsDailyBriefing')}</span>
          </label>
          <input
            type="time"
            className={css.timeInput}
            value={dailyAiBriefingTime}
            disabled={!dailyAiBriefing}
            onChange={e => setDailyAiBriefingTime(e.target.value)}
          />
        </div>
        <span className={css.hint}>{t('settingsDailyBriefingHint')}</span>
      </div>

      <div className={css.section}>
        <div className={css.row}>
          <span className={css.label}>{t('settingsPollSeconds')}</span>
          <input
            type="number"
            min={10}
            max={3600}
            className={css.timeInput}
            value={pollSeconds}
            onChange={e => setPollSeconds(e.target.value)}
          />
        </div>
      </div>

      <div className={css.footer}>
        <button
          type="button"
          className={css.btnPrimary}
          disabled={saving}
          onClick={() => void handleSave()}
        >
          {t('actionSave')}
        </button>
        {savedNotice && <span className={css.noticeOk}>{t('settingsSaved')}</span>}
        {errorMessage !== null && <span className={css.noticeErr} role="alert">{errorMessage}</span>}
      </div>
    </div>
  )
}
