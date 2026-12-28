/** Web configuration for @zhourenke/dsh-reasoning-summary. */
interface Window {
  __ModuleLoader__: {
    load(definition: { id: string; factory: (require: (id: string) => any) => any }): void
  }
}

const NS = 'reasoning-summary'
const PLUGIN_ID = '@zhourenke/dsh-reasoning-summary'

window.__ModuleLoader__.load({
  id: PLUGIN_ID,
  factory: (require) => {
    const React: any = require('react')
    const e = React.createElement
    const { useState } = React

    type Selection = { provider: string; model: string }
    type Group = { id: string; name: string; models: { id: string; name: string }[] }
    type Catalog = {
      status: 'idle' | 'loading' | 'ready' | 'error'
      value: { groups: Group[]; failures: { id: string }[] } | null
    }
    type Draft = { revision: number; models: Selection[] }
    type Translator = (key: string, params?: { n: number }) => string
    type Snapshot = {
      status: 'loading' | 'ready' | 'unavailable'
      value?: { models?: Selection[] }
      writable: boolean
    }
    /** The Host form the plugins page hands to our row's configuration page. */
    type ConfigPageForm = {
      state: Snapshot & { revision?: number }
      mutate(
        ops: ReadonlyArray<{ op: 'set'; path: readonly string[]; value: unknown }>,
        expectedRevision?: number,
      ): Promise<boolean>
    }

    const zh: Record<string, string> = {
      description: '为选定模型在调用工具前生成并传递行动摘要。',
      models: '触发模型',
      modelsHint: '默认不启用。勾选并保存后从下一步生效，不会切换会话模型。',
      unverified: '已选择，暂时无法核实',
      conflict: '设置已在别处更新。请载入最新设置后重新勾选。',
      reload: '载入最新设置',
      partial: '部分服务商的模型目录未能加载。',
      loading: '正在加载模型目录…',
      retry: '重试',
      selected: '已选择 {n} 个模型',
      unavailableGroup: '已保存但当前不可用',
      noModels: '当前没有可用的模型目录。',
      readOnly: '设置当前为只读。',
      formUnavailable: '当前配置不可用。',
      save: '保存',
      saving: '保存中…',
      saveFailed: '保存失败，请重试。',
      catalogFailed: '模型目录加载失败；已保存的选择不会被自动删除。',
    }
    const en: Record<string, string> = {
      description: 'Require and relay an action summary before tool calls on selected models.',
      models: 'Trigger models',
      modelsHint: 'Off by default. Save your selection to apply it from the next step without switching models.',
      unverified: 'Selected, availability unknown',
      conflict: 'Settings changed elsewhere. Reload the latest settings and select your models again.',
      reload: 'Reload settings',
      partial: 'Some providers could not load their models.',
      loading: 'Loading model catalog…',
      retry: 'Retry',
      selected: '{n} model(s) selected',
      unavailableGroup: 'Saved but currently unavailable',
      noModels: 'No model catalog is currently available.',
      readOnly: 'Settings are read-only.',
      formUnavailable: 'This configuration is not available.',
      save: 'Save',
      saving: 'Saving…',
      saveFailed: 'Save failed; please try again.',
      catalogFailed: 'The model catalog could not be loaded; saved selections were not removed.',
    }

    function keyOf(item: Selection): string {
      return `${item.provider}\u0000${item.model}`
    }

    function selections(items: Selection[] = []): Map<string, Selection> {
      return new Map(items.map(item => [keyOf(item), item]))
    }

    function SummaryCard(props: {
      t: Translator
      form: ConfigPageForm
      useCatalog: (select: (state: Catalog) => Catalog) => Catalog
      pickerGroups: (groups: Group[]) => Group[]
      retry: () => Promise<void>
    }) {
      const { t, form } = props
      const { status, value } = props.useCatalog(state => state)
      const [draft, setDraft] = useState(null) as [Draft | null, (next: Draft | null) => void]
      const [saving, setSaving] = useState(false)
      const [failed, setFailed] = useState(false)
      const { revision, writable } = form.state
      if (form.state.status === 'loading') return null
      if (form.state.status !== 'ready') return e('p', { role: 'status' }, t('formUnavailable'))

      // Keep the revision that the user actually edited. A live form update
      // must not silently rebase the old list onto a newer revision.
      const saved = selections(form.state.value?.models)
      const selected = draft ? selections(draft.models) : saved
      const conflict = draft !== null && draft.revision !== revision && !saving
      const disabled = !writable || revision === undefined || saving || conflict
      const discard = () => { setDraft(null); setFailed(false) }
      const toggle = (item: Selection) => {
        if (disabled || revision === undefined) return
        const next = new Map(selected)
        const key = keyOf(item)
        if (!next.delete(key)) next.set(key, item)
        if (next.size === saved.size && [...next.keys()].every(k => saved.has(k))) return discard()
        setDraft({ revision, models: [...next.values()] })
        setFailed(false)
      }
      const save = async () => {
        if (disabled || !draft) return
        setSaving(true)
        setFailed(false)
        try {
          if (await form.mutate([{ op: 'set', path: ['models'], value: draft.models }], draft.revision)) discard()
          else setFailed(true)
        } catch {
          setFailed(true)
        } finally {
          setSaving(false)
        }
      }

      const groups = props.pickerGroups(value?.groups ?? []).filter(group => group.models.length)
      const other = new Map([...saved, ...selected])
      const row = (item: Selection, name: string) => {
        const key = keyOf(item)
        return e('label', { className: 'rs-model', key },
          e('input', { type: 'checkbox', checked: selected.has(key), disabled, onChange: () => toggle(item) }),
          e('span', null, e('span', { className: 'rs-model-name' }, name),
            e('span', { className: 'rs-route' }, `${item.provider}/${item.model}`),
          ),
        )
      }
      const rows = groups.map(group =>
        e('div', { className: 'rs-model-group', key: group.id },
          e('div', { className: 'rs-provider' }, group.name),
          group.models.map(model => {
            const item = { provider: group.id, model: model.id }
            other.delete(keyOf(item))
            return row(item, model.name || model.id)
          }),
        ),
      )
      const loading = status === 'idle' || status === 'loading'
      const failures = new Set(value?.failures.map(f => f.id))
      const unknown: Selection[] = []
      const missing: Selection[] = []
      for (const item of other.values()) {
        if (status !== 'ready' || failures.has(item.provider)) unknown.push(item)
        else missing.push(item)
      }
      const extra = (items: Selection[], title: string) => items.length
        ? e('div', { className: 'rs-model-group' }, e('div', { className: 'rs-provider' }, t(title)),
          items.map(item => row(item, item.model))) : null

      return e('div', { className: 'rs-field' },
        e('style', null, css),
        !writable ? e('p', { className: 'rs-notice', role: 'status' }, t('readOnly')) : null,
        e('div', { className: 'rs-model-title' },
          e('span', { className: 'rs-model-label' }, t('models')),
          e('span', { className: 'rs-count' }, t('selected', { n: selected.size }))),
        e('p', { className: 'rs-hint' }, t('modelsHint')),
        loading ? e('p', { className: 'rs-notice', role: 'status' }, t('loading')) : null,
        !loading && (status === 'error' || failures.size > 0) ? e('div', { className: 'rs-error', role: 'alert' },
          t(status === 'error' ? 'catalogFailed' : 'partial'),
          e('button', { type: 'button', onClick: props.retry }, t('retry'))) : null,
        rows.length || other.size ? e('fieldset', { className: 'rs-models' },
          e('legend', null, t('models')), rows, extra(unknown, 'unverified'), extra(missing, 'unavailableGroup'))
          : status === 'ready' && !failures.size ? e('p', { className: 'rs-notice' }, t('noModels')) : null,
        conflict ? e('div', { className: 'rs-error', role: 'alert' }, t('conflict'),
          e('button', { type: 'button', onClick: discard }, t('reload'))) : null,
        failed && !conflict ? e('p', { className: 'rs-error', role: 'alert' }, t('saveFailed')) : null,
        e('button', { type: 'button', className: 'rs-save', disabled: disabled || !draft, onClick: save },
          t(saving ? 'saving' : 'save')),
      )
    }

    const css = `
      .rs-field { display: grid; gap: 10px; padding-bottom: 12px; }
      .rs-model-title { display: flex; align-items: center; gap: 8px; }
      .rs-model-label { min-width: 0; color: var(--dsw-alias-label-primary); font-size: 13px; font-weight: 500; line-height: 1.5; }
      .rs-count { color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-module-platform); border-radius: 999px; padding: 1px 8px; font-size: 11px; font-weight: 500; line-height: 17px; white-space: nowrap; margin-left: auto; }
      .rs-hint, .rs-notice { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 1.5; }
      .rs-error { color: var(--dsw-alias-label-error); display: flex; justify-content: space-between; align-items: center; gap: 12px; font-size: 12px; line-height: 1.5; }
      .rs-error button { color: var(--dsw-alias-state-business-primary); cursor: pointer; background: transparent; border: 0; padding: 0; font: inherit; }
      .rs-models { border: .5px solid var(--dsw-alias-border-l4); border-radius: 8px; display: grid; gap: 6px; min-width: 0; max-height: 280px; margin: 0; padding: 10px; overflow: auto; }
      .rs-models legend { color: var(--dsw-alias-label-secondary); padding: 0 4px; font-size: 12px; }
      .rs-model-group { display: grid; gap: 6px; }
      .rs-model-group + .rs-model-group { border-top: .5px solid var(--dsw-alias-border-l3); margin-top: 4px; padding-top: 10px; }
      .rs-provider { color: var(--dsw-alias-label-tertiary); padding: 0 6px; font-size: 11px; font-weight: 500; }
      .rs-model { cursor: pointer; border-radius: 6px; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 8px; min-width: 0; padding: 6px; display: grid; }
      .rs-model:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .rs-model > input { margin: 0; }
      .rs-model-name, .rs-route { text-overflow: ellipsis; white-space: nowrap; display: block; overflow: hidden; }
      .rs-model-name { color: var(--dsw-alias-label-primary); font-size: 13px; }
      .rs-route { color: var(--dsw-alias-label-tertiary); margin-top: 2px; font-size: 11px; }
      .rs-save { justify-self: start; cursor: pointer; padding: 5px 14px; border: 1px solid transparent; border-radius: var(--dsw-radius-md); color: var(--dsw-alias-bg-layer-3); background: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 1.5; }
      .rs-save:disabled { cursor: default; opacity: .4; }
      .rs-field button:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
    `

    function apply(ctx: any): void {
      const { slots, configForms, locale, modelDirectories } = ctx
      ctx.effect(() => locale.register(NS, { zh, en }), 'reasoning-summary: locale')
      ctx.effect(() => configForms.whileServed([NS], () => slots.inject('plugins.row.config', () => slots.register({
        name: 'plugins.row.config',
        key: `${PLUGIN_ID}#${NS}`,
        locale: NS,
        inject: () => ({
          hooks: { catalog: modelDirectories.catalogState },
          pickerGroups: (groups: Group[]) => modelDirectories.pickerGroups(groups),
          retry: () => modelDirectories.refreshCatalog(),
        }),
      }, (props: any) => {
        if (props.view !== 'page') return e('span', null, props.t('description'))
        return props.form ? e(SummaryCard, props) : null
      }))), 'reasoning-summary: configuration page')
    }

    return { apply, inject: ['slots', 'configForms', 'locale', 'modelDirectories'] }
  },
})
