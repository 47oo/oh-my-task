import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import { Button, Input, StateDot, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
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
  const idPrefix = useId()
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

  const isDirty = useMemo(() => {
    if (snapshot === null) return false
    const effectiveStorageDir = storageDirDraft.trim() === ''
      ? snapshot.defaults.storageDir
      : storageDirDraft.trim()
    const parsedPoll = Number.parseInt(pollSeconds, 10)
    return (
      effectiveStorageDir !== snapshot.storageDir
      || mainChatTools !== snapshot.mainChatToolsEnabled
      || dailyReminder !== snapshot.dailyReminderEnabled
      || dailyReminderTime !== snapshot.dailyReminderTime
      || dailyAiBriefing !== snapshot.dailyAiBriefingEnabled
      || dailyAiBriefingTime !== snapshot.dailyAiBriefingTime
      || !Number.isFinite(parsedPoll)
      || parsedPoll !== snapshot.reminderPollSeconds
    )
  }, [snapshot, storageDirDraft, mainChatTools, dailyReminder, dailyReminderTime, dailyAiBriefing, dailyAiBriefingTime, pollSeconds])

  const handleSave = async () => {
    if (saving) return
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

  return (
    <div className={css.stack} data-omt-plugin-config="">
      <div className={css.card}>
        <div className={css.header}>
          <h4 className={css.title}>{t('settingsTitle')}</h4>
          <p className={css.subtitle}>{t('settingsSubtitle')}</p>
        </div>

        {loading && snapshot === null ? (
          <div className={css.loadingRow} role="status">
            <StateDot state="ongoing" />
            <span>{t('loadingTasks')}</span>
          </div>
        ) : (
          <>
            <div className={css.field}>
              <label className={css.label} htmlFor={`${idPrefix}-storage-dir`}>{t('settingsStorageDir')}</label>
              <div className={css.inputRow}>
                <Input
                  id={`${idPrefix}-storage-dir`}
                  className={css.flexInput}
                  value={storageDirDraft}
                  placeholder={snapshot?.defaults.storageDir ?? ''}
                  onChange={(e) => {
                    setStorageDirDraft(e.target.value)
                    setSavedNotice(false)
                  }}
                />
                <Button
                  variant="outline"
                  size="sm"
                  disabled={storageDirDraft === ''}
                  onClick={() => {
                    setStorageDirDraft('')
                    setSavedNotice(false)
                  }}
                >
                  {t('settingsResetDefault')}
                </Button>
              </div>
              <p className={css.hint}>
                {t('settingsStorageDirHint', { path: snapshot?.defaults.storageDir ?? '' })}
              </p>
            </div>

            <div className={css.sectionDivider}>
              <div className={css.toggleRow}>
                <div className={css.toggleCopy}>
                  <span className={css.label}>{t('settingsMainChatTools')}</span>
                  <p className={css.hint}>{t('settingsMainChatToolsHint')}</p>
                </div>
                <Switch
                  label={t('settingsMainChatTools')}
                  checked={mainChatTools}
                  onChange={(next) => {
                    setMainChatTools(next)
                    setSavedNotice(false)
                  }}
                />
              </div>
            </div>

            <div className={css.sectionDivider}>
              <div className={css.toggleRow}>
                <div className={css.toggleCopy}>
                  <span className={css.label}>{t('settingsDailyReminder')}</span>
                  <p className={css.hint}>{t('settingsDailyReminderHint')}</p>
                </div>
                <div className={css.rowControls}>
                  <input
                    type="time"
                    aria-label={t('settingsDailyReminder')}
                    className={css.compactInput}
                    value={dailyReminderTime}
                    disabled={!dailyReminder}
                    onChange={(e) => {
                      setDailyReminderTime(e.target.value)
                      setSavedNotice(false)
                    }}
                  />
                  <Switch
                    label={t('settingsDailyReminder')}
                    checked={dailyReminder}
                    onChange={(next) => {
                      setDailyReminder(next)
                      setSavedNotice(false)
                    }}
                  />
                </div>
              </div>
            </div>

            <div className={css.sectionDivider}>
              <div className={css.toggleRow}>
                <div className={css.toggleCopy}>
                  <span className={css.label}>{t('settingsDailyBriefing')}</span>
                  <p className={css.hint}>{t('settingsDailyBriefingHint')}</p>
                </div>
                <div className={css.rowControls}>
                  <input
                    type="time"
                    aria-label={t('settingsDailyBriefing')}
                    className={css.compactInput}
                    value={dailyAiBriefingTime}
                    disabled={!dailyAiBriefing}
                    onChange={(e) => {
                      setDailyAiBriefingTime(e.target.value)
                      setSavedNotice(false)
                    }}
                  />
                  <Switch
                    label={t('settingsDailyBriefing')}
                    checked={dailyAiBriefing}
                    onChange={(next) => {
                      setDailyAiBriefing(next)
                      setSavedNotice(false)
                    }}
                  />
                </div>
              </div>
            </div>

            <div className={css.sectionDivider}>
              <div className={css.toggleRow}>
                <label className={css.label} htmlFor={`${idPrefix}-poll`}>{t('settingsPollSeconds')}</label>
                <Input
                  id={`${idPrefix}-poll`}
                  type="number"
                  min={10}
                  max={3600}
                  className={css.numberInput}
                  value={pollSeconds}
                  onChange={(e) => {
                    setPollSeconds(e.target.value)
                    setSavedNotice(false)
                  }}
                />
              </div>
            </div>

            {errorMessage !== null && (
              <div className={css.errorBox} role="alert">{errorMessage}</div>
            )}

            <div className={css.footer}>
              <Button
                variant="primary"
                size="sm"
                disabled={saving || !isDirty}
                onClick={() => void handleSave()}
              >
                {t('actionSave')}
              </Button>
              {savedNotice && <span className={css.statusOk} role="status">{t('settingsSaved')}</span>}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
