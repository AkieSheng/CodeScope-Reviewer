import { providerErrorText, useLocale } from '../i18n';
import { useEffect, useRef, useState } from 'react';
import { isLoopbackUrl, normalizeBaseUrl, ruleIds } from '@codescope/shared';
import type { ExternalCheckerConfig, SettingsTestResult, SettingsView } from '@codescope/shared';
import { api, requestErrorText } from '../api';
import { Modal } from './Modal';

type CheckerDraft = Omit<ExternalCheckerConfig, 'args'> & { args: string; approve?: boolean };
const endpoints = {
  ollama: 'http://127.0.0.1:11434/v1', lmStudio: 'http://127.0.0.1:1234/v1', openai: 'https://api.openai.com/v1',
} as const;

export function SettingsModal({ settings, onClose, onSave }: {
  settings?: SettingsView; onClose: () => void; onSave: (settings: SettingsView) => void;
}) {
  const { t } = useLocale();
  return <Modal title={t('settings')} onClose={onClose}>
    {settings ? <SettingsForm settings={settings} onSave={onSave} onClose={onClose} /> : <p className="pane-empty">{t('settingsUnavailable')}</p>}
  </Modal>;
}

function SettingsForm({ settings, onSave, onClose }: {
  settings: SettingsView; onSave: (settings: SettingsView) => void; onClose: () => void;
}) {
  const { locale, t } = useLocale();
  const [baseUrl, setBaseUrl] = useState(settings.provider.baseUrl);
  const [proxyUrl, setProxyUrl] = useState(settings.provider.proxyUrl ?? '');
  const [fastModel, setFastModel] = useState(settings.provider.fastModel);
  const [deepModel, setDeepModel] = useState(settings.provider.deepModel);
  const [apiKey, setApiKey] = useState('');
  const [removeKey, setRemoveKey] = useState(false);
  const [ideProtocol, setIdeProtocol] = useState(settings.ideProtocol);
  const [localOnly, setLocalOnly] = useState(settings.localOnly);
  const [cloudApproved, setCloudApproved] = useState(settings.cloudApproved);
  const [rules, setRules] = useState(settings.rules);
  const [checkers, setCheckers] = useState<CheckerDraft[]>(() =>
    settings.checkers.map((checker) => ({ ...checker, args: JSON.stringify(checker.args) })));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [testTier, setTestTier] = useState<'fast' | 'deep'>('fast');
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<SettingsTestResult>();
  const testRequest = useRef<AbortController>(null);
  const invalidLocal = localOnly && !isLoopbackUrl(baseUrl);
  const invalidProxy = !!proxyUrl.trim() && !/^https?:$/.test(URL.parse(proxyUrl.trim())?.protocol ?? '');
  const savedKeyApplies = normalizeBaseUrl(baseUrl) === normalizeBaseUrl(settings.provider.baseUrl);
  const model = testTier === 'fast' ? fastModel : deepModel;
  const keyPatch = removeKey || apiKey.trim() ? { apiKey: removeKey ? '' : apiKey.trim() } : {};
  useEffect(() => () => testRequest.current?.abort(), []);

  function resetTest() {
    testRequest.current?.abort();
    setTesting(false);
    setResult(undefined);
  }

  function changeEndpoint(value: string) {
    resetTest();
    if (normalizeBaseUrl(value) !== normalizeBaseUrl(baseUrl)) {
      setApiKey('');
      setRemoveKey(false);
      setCloudApproved(false);
    }
    setBaseUrl(value);
  }

  async function testConnection() {
    const controller = new AbortController();
    testRequest.current = controller;
    setTesting(true);
    setResult(undefined);
    try {
      const response = await api<SettingsTestResult>('settings/test', { method: 'POST', signal: controller.signal,
        body: { baseUrl, proxyUrl, model, tier: testTier, localOnly, ...keyPatch } });
      if (!controller.signal.aborted) setResult(response);
    } catch (failure) {
      if (!controller.signal.aborted) setResult({ ok: false, error: requestErrorText(failure, locale) });
    } finally {
      if (!controller.signal.aborted) setTesting(false);
    }
  }

  function editChecker(id: string, patch: Partial<CheckerDraft>) {
    setCheckers((items) => items.map((checker) => checker.id === id ? { ...checker, ...patch } : checker));
  }
  return <form className="modal-form" onSubmit={async (event) => {
    event.preventDefault();
    if (invalidLocal || invalidProxy) return;
    setBusy(true);
    setError('');
    try {
      const configs: ExternalCheckerConfig[] = [];
      for (const { args, approve, ...checker } of checkers) {
        let parsed: unknown;
        try { parsed = JSON.parse(args); } catch {}
        if (!Array.isArray(parsed) || parsed.some((value) => typeof value !== 'string')) {
          setError(t('invalidArgs', checker.name));
          return;
        }
        configs.push({ ...checker, args: parsed });
      }
      const updates = { baseUrl, proxyUrl, fastModel, deepModel, ideProtocol, localOnly, cloudApproved,
        ...(cloudApproved && { cloudApprovedUrl: baseUrl }), rules, checkers: configs,
        approveCheckers: checkers.filter(({ approve }) => approve).map(({ id }) => id),
        ...keyPatch };
      onSave(await api<SettingsView>('settings', { method: 'PATCH', body: updates }));
      onClose();
    } catch (failure) { setError(requestErrorText(failure, locale)); }
    finally { setBusy(false); }
  }}>
    <div className="endpoint-options">
      <label>{t('baseUrl')}<input type="url" value={baseUrl} required aria-invalid={invalidLocal}
        aria-describedby={invalidLocal ? 'loopback-notice' : undefined} onChange={(event) => changeEndpoint(event.target.value)} /></label>
      {invalidLocal && <div className="loopback-notice" id="loopback-notice" role="status">
        <span>{t('localOnlyBlocked')}</span>
        <button type="button" className="subtle-button" onClick={() => changeEndpoint(endpoints.ollama)}>{t('useOllama')}</button>
      </div>}
      <div className="button-row" aria-label={t('endpointPresets')} role="group">
        {(Object.keys(endpoints) as Array<keyof typeof endpoints>).map((id) =>
          <button type="button" className="outlined" key={id} onClick={() => changeEndpoint(endpoints[id])}>
            {t(id)}
          </button>)}
      </div>
    </div>
    <label>{t('proxyUrl')}<input type="url" value={proxyUrl} placeholder={t('proxyAuto')} aria-invalid={invalidProxy}
      onChange={(event) => { resetTest(); setProxyUrl(event.target.value); }} /></label>
    <div className="field-pair">
      <label>{t('fastModel')}<input value={fastModel} required onChange={(event) => { resetTest(); setFastModel(event.target.value); }} /></label>
      <label>{t('deepModel')}<input value={deepModel} required onChange={(event) => { resetTest(); setDeepModel(event.target.value); }} /></label>
    </div>
    <label>{t('apiKey')}<input type="password" autoComplete="new-password"
      placeholder={savedKeyApplies && settings.provider.hasApiKey ? '••••••••' : ''} value={apiKey} disabled={removeKey}
      onChange={(event) => { resetTest(); setApiKey(event.target.value); }} /></label>
    {savedKeyApplies && settings.provider.keySource === 'stored' && <label className="checkbox-label">
      <input type="checkbox" checked={removeKey} onChange={(event) => { resetTest(); setRemoveKey(event.target.checked); }} /> {t('clearKey')}
    </label>}
    <div className="button-row connection-test">
      <select aria-label={t('modelTier')} value={testTier} onChange={(event) => {
        resetTest(); setTestTier(event.target.value as 'fast' | 'deep');
      }}>
        <option value="fast">{t('fastModel')}</option><option value="deep">{t('deepModel')}</option>
      </select>
      <button type="button" className="outlined" disabled={testing || invalidLocal || invalidProxy || !baseUrl.trim() || !model.trim()}
        onClick={() => void testConnection()}>{t(testing ? 'testingConnection' : 'testConnection')}</button>
      {result && <span role="status" className={result.ok ? 'muted' : 'error-text'}>{result.ok ? t('connectionOk', result.latencyMs) :
        result.code ? providerErrorText(t,
          t(({ LOCAL_ONLY_BLOCKED: 'localOnlyBlocked', TIMEOUT: 'providerTimeout', UPSTREAM_ERROR: 'providerError' } as const)[result.code]),
          result.detail) : result.status ? providerErrorText(t, t('providerError'), result.detail ?? result.error) : result.error}</span>}
    </div>
    <label>{t('ideProtocol')}<select value={ideProtocol} onChange={(event) => setIdeProtocol(event.target.value as SettingsView['ideProtocol'])}>
      <option value="vscode">VS Code</option><option value="cursor">Cursor</option><option value="windsurf">Windsurf</option>
    </select></label>
    <div className="button-row">
      <label className="checkbox-label"><input type="checkbox" checked={localOnly} onChange={(event) => {
        resetTest();
        setLocalOnly(event.target.checked);
        if (event.target.checked) setCloudApproved(false);
      }} /> {t('localOnly')}</label>
      <label className="checkbox-label"><input type="checkbox" checked={cloudApproved} disabled={localOnly}
        onChange={(event) => setCloudApproved(event.target.checked)} /> {t('cloudApproved')}</label>
    </div>
    <fieldset className="rule-options"><legend>{t('builtinRules')}</legend>
      {ruleIds.map((rule) => <label key={rule} className="checkbox-label">
        <input type="checkbox" checked={rules[rule]} onChange={(event) => setRules({ ...rules, [rule]: event.target.checked })} />
        {t(rule)}
      </label>)}
    </fieldset>
    <fieldset className="checker-options"><legend>{t('externalCheckers')}</legend>
      {checkers.map((checker) => <div className="checker-form" key={checker.id}>
        <label>{t('name')}<input required value={checker.name} onChange={(event) => editChecker(checker.id, { name: event.target.value })} /></label>
        <label>{t('command')}<input required value={checker.command} placeholder="node" onChange={(event) =>
          editChecker(checker.id, { command: event.target.value, allowed: false, approve: false })} /></label>
        <label>{t('args')}<textarea rows={2} required value={checker.args} onChange={(event) =>
          editChecker(checker.id, { args: event.target.value, allowed: false, approve: false })} /></label>
        <div className="button-row">
          <label className="checkbox-label"><input type="checkbox" checked={checker.allowed} onChange={(event) =>
            editChecker(checker.id, { allowed: event.target.checked, approve: event.target.checked })} /> {t('allowExecution')}</label>
          <label className="checkbox-label"><input type="checkbox" checked={checker.enabled} onChange={(event) =>
            editChecker(checker.id, { enabled: event.target.checked })} /> {t('enabled')}</label>
          <button type="button" className="subtle-button" onClick={() => setCheckers((items) =>
            items.filter(({ id }) => id !== checker.id))}>{t('remove')}</button>
        </div>
      </div>)}
      <button type="button" className="outlined" onClick={() => setCheckers((items) => [...items, {
        id: crypto.randomUUID(), name: '', command: '', args: '[]', enabled: false, allowed: false,
      }])}>{t('addChecker')}</button>
    </fieldset>
    {error && <p role="alert" className="error-text">{error}</p>}
    <div className="modal-actions"><button type="button" onClick={onClose}>{t('cancel')}</button><button className="primary" disabled={busy || invalidLocal || invalidProxy}>{t('save')}</button></div>
  </form>;
}
