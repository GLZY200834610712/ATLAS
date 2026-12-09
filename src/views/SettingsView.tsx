import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  CircleCheck,
  CircleX,
  Clock3,
  Database,
  Download,
  Eye,
  EyeOff,
  FolderOpen,
  Info,
  Keyboard,
  LoaderCircle,
  Monitor,
  Moon,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  WandSparkles,
} from 'lucide-react';
import type { ApiSettings, LearningStatsView, LlmProtocol, ThemeMode } from '@shared/types';
import { PROVIDER_PRESETS } from '@shared/providers';
import { useApp } from '../state/AppStore';
import { Segmented, Switch } from '../components/Controls';
import { cleanError } from '../lib/format';

export function SettingsView() {
  const { settings, appInfo, saveSettings, refreshSettings, toast, resolvedTheme } = useApp();
  const [api, setApi] = useState<ApiSettings | null>(settings?.api ?? null);
  const [keyInput, setKeyInput] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    latencyMs?: number;
    model?: string;
    reply?: string;
    error?: string;
  } | null>(null);
  const [learning, setLearning] = useState<LearningStatsView | null>(null);
  const [learningBusy, setLearningBusy] = useState(false);
  const [learningBusyId, setLearningBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (settings) setApi(settings.api);
  }, [settings]);

  useEffect(() => {
    void window.atlas.learning
      .stats()
      .then((stats) => setLearning(stats))
      .catch(() => setLearning(null));
  }, []);

  const dirty = useMemo(() => {
    if (!settings || !api) return false;
    return JSON.stringify(api) !== JSON.stringify(settings.api) || Boolean(keyInput);
  }, [api, keyInput, settings]);

  if (!settings || !api) {
    return (
      <div className="loading-block" style={{ height: '70vh' }}>
        <LoaderCircle className="spinner" />
        正在读取设置…
      </div>
    );
  }

  const updateApi = (patch: Partial<ApiSettings>) => {
    setApi((prev) => (prev ? { ...prev, ...patch } : prev));
    setTestResult(null);
  };

  const selectPreset = (presetId: string) => {
    const preset = PROVIDER_PRESETS.find((item) => item.id === presetId);
    if (!preset) return;
    updateApi({
      provider: preset.id,
      protocol: preset.protocol,
      baseUrl: preset.baseUrl,
      model: preset.model,
      visionModel: preset.visionModel,
    });
  };

  const save = async (notify = true) => {
    if (!api) return;
    if (settings.hasStoredKey && !settings.hasApiKey && !keyInput.trim()) {
      toast('error', '请重新输入 API Key', settings.apiKeyError || '已保存的密钥无法解密，需要重新填写。');
      return;
    }
    setSaving(true);
    try {
      const patch: Parameters<typeof saveSettings>[0] = { api };
      if (keyInput.trim()) patch.apiKey = keyInput.trim();
      const next = await saveSettings(patch, false);
      if (next) {
        setKeyInput('');
        setTestResult(null);
        if (notify) toast('success', '模型设置已保存');
      }
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    if (!api || testing) return;
    if (!settings.hasApiKey && !keyInput.trim()) {
      toast('error', '请先填写 API Key', settings.apiKeyError || '当前没有可用的密钥。');
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const result = await window.atlas.settings.test({
        ...api,
        ...(keyInput.trim() ? { apiKey: keyInput.trim() } : {}),
      });
      setTestResult(result);
      if (result.ok) toast('success', '连接成功', `${result.latencyMs ?? 0}ms · ${result.model ?? api.model}`);
      else toast('error', '连接失败', result.error || '请检查 API Key 与 Base URL');
    } catch (error) {
      const message = cleanError(error);
      setTestResult({ ok: false, error: message });
      toast('error', '连接测试失败', message);
    } finally {
      setTesting(false);
    }
  };

  const clearKey = async () => {
    const next = await saveSettings({ apiKey: null }, false);
    if (next) {
      setKeyInput('');
      toast('success', '已清除 API Key');
    }
  };

  const setTheme = async (theme: ThemeMode) => {
    await saveSettings({ appearance: { theme } }, false);
  };

  const toggleReduceMotion = async (value: boolean) => {
    await saveSettings({ appearance: { reduceMotion: value } }, false);
  };

  const exportLearning = async () => {
    setLearningBusy(true);
    try {
      const result = await window.atlas.learning.export();
      toast('success', '学习数据已导出', result.path, {
        label: '在文件夹中显示',
        onClick: () => void window.atlas.app.showItemInFolder(result.path),
      });
    } catch (error) {
      toast('error', '导出失败', cleanError(error));
    } finally {
      setLearningBusy(false);
    }
  };

  /** v1.5.4：用现有“自动框→人工框”样本立即学习（允许 2 对，默认 3 对自动）。 */
  const activateLearning = async (notebookId: string) => {
    setLearningBusyId(notebookId);
    try {
      const result = await window.atlas.learning.activate(notebookId);
      const refreshed = await window.atlas.learning.stats();
      setLearning(refreshed);
      if (result.calibration) {
        toast(
          'success',
          `已学习：${result.notebookName ?? '当前笔记'}`,
          `用了 ${result.calibration.samples} 对人工截图修正；下次识别/截图校验会自动应用。已有截图需要重新识别才会更新。`,
        );
      }
    } catch (error) {
      toast('error', '学习失败', cleanError(error));
    } finally {
      setLearningBusyId(null);
    }
  };

  const deactivateLearning = async (notebookId: string) => {
    setLearningBusyId(notebookId);
    try {
      const removed = await window.atlas.learning.deactivate(notebookId);
      const refreshed = await window.atlas.learning.stats();
      setLearning(refreshed);
      toast(
        removed ? 'success' : 'info',
        removed ? '已停用学习校准' : '这项校准原本未激活',
        '之后按默认阈值（3 对）自动学习。',
      );
    } catch (error) {
      toast('error', '停用失败', cleanError(error));
    } finally {
      setLearningBusyId(null);
    }
  };

  const providerLabel = PROVIDER_PRESETS.find((item) => item.id === api.provider)?.name ?? '自定义接口';

  return (
    <div className="page settings-page">
      <header className="page-head">
        <div>
          <div className="eyebrow">
            <span className="eyebrow__dot" />
            PREFERENCES
          </div>
          <h1 className="page-title">设置</h1>
          <p className="page-sub">模型服务、外观与本地存储。所有文件都保存在 E:\ATLAS，不会上传到 ATLAS 自己的服务器。</p>
        </div>
        <div className="page-actions">
          <span className={`chip ${settings.hasApiKey ? 'chip--green' : 'chip--orange'}`}>
            <span className={`status-dot ${settings.hasApiKey ? 'is-ready' : ''}`} />
            {settings.apiKeyError ? '密钥需重新填写' : settings.hasApiKey ? 'API 已连接' : '尚未配置 API'}
          </span>
        </div>
      </header>

      <section className="settings-card card">
        <div className="settings-card__head">
          <div className="settings-card__icon">
            <Sparkles />
          </div>
          <div className="grow">
            <h2>模型服务</h2>
            <p>ATLAS 不绑定厂商。任何兼容 OpenAI Chat Completions 的视觉模型都可以直接使用。</p>
          </div>
          <span className="chip">{providerLabel}</span>
        </div>

        <div className="provider-grid">
          {PROVIDER_PRESETS.map((preset) => (
            <button
              key={preset.id}
              className={`provider-card${api.provider === preset.id ? ' is-active' : ''}`}
              onClick={() => selectPreset(preset.id)}
            >
              <div className="provider-card__top">
                <strong>{preset.name}</strong>
                <span>{preset.tag}</span>
              </div>
              <p>{preset.note}</p>
              {api.provider === preset.id && (
                <span className="provider-card__check">
                  <Check />
                </span>
              )}
            </button>
          ))}
        </div>

        <div className="settings-form">
          <div className="field">
            <label className="field__label">
              Base URL
              <span className="field__hint">接口根地址，通常以 /v1 结尾</span>
            </label>
            <input
              className="input input--mono"
              value={api.baseUrl}
              onChange={(event) => updateApi({ baseUrl: event.target.value })}
              placeholder="https://api.openai.com/v1"
              spellCheck={false}
            />
          </div>

          <div className="field">
            <label className="field__label">
              API Key
              {settings.hasApiKey && <span className="security-tag"><ShieldCheck />已安全保存在本机</span>}
            </label>
            <div className="input-wrap">
              <input
                className="input input--mono"
                type={showKey ? 'text' : 'password'}
                value={keyInput}
                onChange={(event) => {
                  setKeyInput(event.target.value);
                  setTestResult(null);
                }}
                placeholder={settings.hasApiKey ? `已保存 ·••••••••${settings.apiKeyPreview}` : 'sk-...'}
                spellCheck={false}
                autoComplete="off"
              />
              <div className="input-wrap__suffix">
                <button className="icon-btn" onClick={() => setShowKey((value) => !value)} type="button" aria-label="显示密钥">
                  {showKey ? <EyeOff /> : <Eye />}
                </button>
              </div>
            </div>
            <div className="row gap-8" style={{ marginTop: 2 }}>
              <span className="field__hint">使用 Electron safeStorage（Windows DPAPI）加密后保存在本机。</span>
              {settings.hasApiKey && (
                <button className="btn btn--ghost btn--sm" onClick={() => void clearKey()}>
                  清除密钥
                </button>
              )}
            </div>
            {settings.apiKeyError && (
              <div className="error-banner" style={{ marginTop: 8, marginBottom: 0 }}>
                <CircleX />
                <div className="grow">
                  <strong>已保存的 API Key 无法解密</strong>
                  <span>
                    可能来自另一个运行环境或系统账户。请在上方重新输入 API Key 并保存，ATLAS 会用新的本机备用加密再存一份。
                  </span>
                </div>
              </div>
            )}
          </div>

          <div className="form-grid two">
            <div className="field">
              <label className="field__label">文本模型</label>
              <input
                className="input input--mono"
                value={api.model}
                onChange={(event) => updateApi({ model: event.target.value })}
                placeholder="deepseek-chat / qwen-plus"
                spellCheck={false}
              />
              <span className="field__hint">用于生成思维导图、连接测试。</span>
            </div>
            <div className="field">
              <label className="field__label">
                视觉模型
                <span className="field__hint">必须支持图片输入</span>
              </label>
              <input
                className="input input--mono"
                value={api.visionModel}
                onChange={(event) => updateApi({ visionModel: event.target.value })}
                placeholder="qwen-vl-max / gpt-4.1"
                spellCheck={false}
              />
              <span className="field__hint">用于识别照片、做题和提取画书。</span>
            </div>
          </div>

          <div className="test-row">
            <button className="btn" onClick={() => void test()} disabled={testing}>
              {testing ? <LoaderCircle className="spinner" /> : <WandSparkles />}
              测试连接
            </button>
            {testResult && (
              <span className={`test-result ${testResult.ok ? 'is-ok' : 'is-error'}`}>
                {testResult.ok ? <CircleCheck /> : <CircleX />}
                {testResult.ok
                  ? `${testResult.latencyMs ?? 0}ms · ${testResult.model ?? api.model}`
                  : testResult.error || '连接失败'}
              </span>
            )}
          </div>

          <button className="advanced-toggle" onClick={() => setAdvanced((value) => !value)}>
            <SlidersHorizontal />
            高级参数
            <span className={`advanced-toggle__chevron${advanced ? ' is-open' : ''}`}>⌄</span>
          </button>

          {advanced && (
            <div className="advanced-panel">
              <div className="form-grid two">
                <div className="field">
                  <label className="field__label">协议</label>
                  <Segmented<LlmProtocol>
                    value={api.protocol}
                    onChange={(protocol) => updateApi({ protocol })}
                    options={[
                      { value: 'openai', label: 'OpenAI 兼容' },
                      { value: 'gemini', label: 'Gemini 原生' },
                    ]}
                  />
                </div>
                <div className="field">
                  <label className="field__label">图片并发数</label>
                  <div className="stepper">
                    {[1, 2, 3, 4, 5].map((value) => (
                      <button
                        key={value}
                        className={`stepper__item${api.concurrency === value ? ' is-active' : ''}`}
                        onClick={() => updateApi({ concurrency: value })}
                      >
                        {value}
                      </button>
                    ))}
                  </div>
                  <span className="field__hint">并发越高越快，但更容易触发限流。</span>
                </div>
              </div>
              <div className="form-grid three">
                <div className="field">
                  <label className="field__label">Temperature</label>
                  <input
                    className="input"
                    type="number"
                    min={0}
                    max={2}
                    step={0.05}
                    value={api.temperature}
                    onChange={(event) => updateApi({ temperature: Number(event.target.value) })}
                  />
                </div>
                <div className="field">
                  <label className="field__label">Max tokens</label>
                  <input
                    className="input"
                    type="number"
                    min={512}
                    max={32000}
                    step={256}
                    value={api.maxTokens}
                    onChange={(event) => updateApi({ maxTokens: Number(event.target.value) })}
                  />
                </div>
                <div className="field">
                  <label className="field__label">超时（秒）</label>
                  <input
                    className="input"
                    type="number"
                    min={20}
                    max={600}
                    step={10}
                    value={api.timeoutSec}
                    onChange={(event) => updateApi({ timeoutSec: Number(event.target.value) })}
                  />
                </div>
              </div>
              {/* v1.5：统一 API 调度的真实限额（0 = 不额外限制，交给服务商额度） */}
              <div className="form-grid three">
                <div className="field">
                  <label className="field__label">每分钟请求上限（RPM）</label>
                  <input
                    className="input"
                    type="number"
                    min={0}
                    max={6000}
                    step={10}
                    value={api.rpm ?? 60}
                    onChange={(event) => updateApi({ rpm: Math.max(0, Number(event.target.value) || 0) })}
                  />
                  <span className="field__hint">0 表示不额外限制；遇到 429 会自动退避，不会失败。</span>
                </div>
                <div className="field">
                  <label className="field__label">每分钟 token 上限（TPM）</label>
                  <input
                    className="input"
                    type="number"
                    min={0}
                    max={20000000}
                    step={10000}
                    value={api.tpm ?? 600000}
                    onChange={(event) => updateApi({ tpm: Math.max(0, Number(event.target.value) || 0) })}
                  />
                  <span className="field__hint">用于预扣估算，实际用量会在响应后修正。</span>
                </div>
                <div className="field">
                  <label className="field__label">429 自动重试次数</label>
                  <div className="stepper">
                    {[0, 1, 2, 3, 4, 5].map((value) => (
                      <button
                        key={value}
                        className={`stepper__item${(api.maxRetries ?? 2) === value ? ' is-active' : ''}`}
                        onClick={() => updateApi({ maxRetries: value })}
                      >
                        {value}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
              <div className="switch-row" style={{ marginTop: 4 }}>
                <div className="switch-row__text">
                  <strong>复用相同图片的识别缓存</strong>
                  <span>
                    相同原图 + 相同模型 + 相同提示词版本直接复用上次成功结果，不重复消耗 token；
                    提示词或模型变化后缓存会自动失效。
                  </span>
                </div>
                <Switch
                  checked={api.cache !== false}
                  onChange={(value) => updateApi({ cache: value })}
                  label="识别缓存"
                />
              </div>
              <div className="switch-row">
                <div className="switch-row__text">
                  <strong>要求 JSON 输出</strong>
                  <span>接口支持 response_format 时更稳定；不支持时 ATLAS 会提示词约束。</span>
                </div>
                <Switch checked={api.jsonMode} onChange={(jsonMode) => updateApi({ jsonMode })} label="JSON 输出" />
              </div>
            </div>
          )}

          <div className="settings-actions">
            <span className="field__hint">
              {dirty ? '有未保存的修改' : '所有修改已保存'}
            </span>
            <button className="btn btn--primary" onClick={() => void save()} disabled={saving}>
              {saving ? <LoaderCircle className="spinner" /> : null}
              保存设置
            </button>
          </div>
        </div>
      </section>

      <section className="settings-card card">
        <div className="settings-card__head">
          <div className="settings-card__icon" style={{ background: 'var(--orange-soft)', color: 'var(--orange)' }}>
            {resolvedTheme === 'dark' ? <Moon /> : <Sun />}
          </div>
          <div className="grow">
            <h2>外观</h2>
            <p>跟随系统，或固定为浅色 / 深色。动画会在系统开启「减少动态效果」时自动降级。</p>
          </div>
        </div>
        <div className="appearance-row">
          <div className="theme-options">
            {(
              [
                { value: 'light', label: '浅色', icon: Sun },
                { value: 'dark', label: '深色', icon: Moon },
                { value: 'auto', label: '跟随系统', icon: Monitor },
              ] as const
            ).map((option) => (
              <button
                key={option.value}
                className={`theme-option${settings.appearance.theme === option.value ? ' is-active' : ''}`}
                onClick={() => void setTheme(option.value)}
              >
                <span className={`theme-option__preview theme-option__preview--${option.value}`}>
                  <span />
                  <span />
                </span>
                <span className="theme-option__label">
                  <option.icon />
                  {option.label}
                </span>
              </button>
            ))}
          </div>
          <div className="switch-row" style={{ marginLeft: 'auto', minWidth: 260 }}>
            <div className="switch-row__text">
              <strong>减少动态效果</strong>
              <span>关闭页面转场与弹窗弹性。</span>
            </div>
            <Switch
              checked={settings.appearance.reduceMotion}
              onChange={(value) => void toggleReduceMotion(value)}
              label="减少动态效果"
            />
          </div>
        </div>
      </section>

      <section className="settings-card card">
        <div className="settings-card__head">
          <div className="settings-card__icon" style={{ background: 'var(--green-soft)', color: 'var(--green)' }}>
            <FolderOpen />
          </div>
          <div className="grow">
            <h2>存储</h2>
            <p>笔记、原图、Word 与思维导图都在本机 E:\ATLAS 内按类别保存。</p>
          </div>
        </div>
        <div className="path-list">
          {[
            { label: '数据根目录', value: settings.storage.root },
            { label: 'Word 导出', value: settings.storage.exportWordDir },
            { label: '思维导图导出', value: settings.storage.exportMindmapDir },
          ].map((row) => (
            <div className="path-row" key={row.label}>
              <span>{row.label}</span>
              <code>{row.value}</code>
              <button className="icon-btn" onClick={() => void window.atlas.app.openPath(row.value)} title="打开">
                <FolderOpen />
              </button>
            </div>
          ))}
        </div>
      </section>

      <section className="settings-card card">
        <div className="settings-card__head">
          <div className="settings-card__icon" style={{ background: 'var(--accent-soft)', color: 'var(--accent-strong)' }}>
            <Database />
          </div>
          <div className="grow">
            <h2>本机学习数据</h2>
            <p>
              人工框选、人工截图与方向确认会记录到本机学习库，仅用于提升你自己的识别/截图精度；
              不会上传，也不写进 03-数据。同一本书积累 3 条以上人工截图修正后，自动截图会参考用户偏好的偏移。
            </p>
          </div>
          <span className="chip">{learning?.total ?? 0} 条修正</span>
        </div>
        <div className="path-list">
          <div className="path-row">
            <span>学习库文件</span>
            <code>{learning?.file ?? '05-配置/学习数据/corrections.jsonl'}</code>
            <button
              className="icon-btn"
              title="打开学习数据文件夹"
              onClick={() => {
                const file = learning?.file ?? '';
                const folder = file.replace(/[\\/][^\\/]+$/, '');
                if (folder) void window.atlas.app.openPath(folder);
              }}
            >
              <FolderOpen />
            </button>
          </div>
          <div className="path-row">
            <span>样本构成</span>
            <code>
              框选 {learning?.byAction['manual-regions'] ?? 0} · 范围/截图确认{' '}
              {learning?.byAction['scope-confirmed'] ?? 0} · 方向{' '}
              {learning?.byAction['orientation-confirmed'] ?? 0} · 可校准对照{' '}
              {learning?.byAction['manual-crop'] ?? 0}
            </code>
            <span className="muted tiny">
              {learning?.lastAt ? new Date(learning.lastAt).toLocaleString() : '暂无样本'}
            </span>
          </div>
        </div>
        <p className="field__hint" style={{ margin: '10px 0 0' }}>
          全部人工修正都会计入学习库（普通框选、范围确认、方向修正、人工截图都算命）；
          其中只有记录了「自动框 → 人工框」前后对照的修正，才能直接驱动截图框校准。
          历史框选会在首次打开本页时自动补学一次，可推出对照的样本已计入下方。
        </p>
        <div className="learning-calibrations">
          {(learning?.calibrations ?? []).length === 0 ? (
            <p className="field__hint" style={{ marginTop: 0 }}>
              还没有可用于“截图框校准”的样本。注意：普通「框选」和「确认截图」不算；
              只有在截图确认里点「重新框选/人工框选截图」并保存时，系统才知道“自动框”和“人工框”的差异。
            </p>
          ) : (
            (learning?.calibrations ?? []).map((candidate) => {
              const active = candidate.active;
              const enough = candidate.pairs >= candidate.required;
              const canLearn = !active && candidate.pairs >= 2;
              const calibration = candidate.activated ?? candidate.automatic;
              return (
                <div className="learning-calibration" key={candidate.notebookId}>
                  <div className="grow">
                    <strong>{candidate.notebookName || candidate.notebookId}</strong>
                    <span className="field__hint">
                      可用于截图框校准的修正对 {candidate.pairs}/{candidate.required}
                      {active
                        ? ' · 已激活'
                        : enough
                          ? ' · 已够自动学习阈值'
                          : candidate.pairs >= 2
                            ? ' · 可立即用现有数据学习'
                            : ` · 还差 ${Math.max(0, 2 - candidate.pairs)} 对可手动学习`}
                    </span>
                    {calibration && (
                      <span className="learning-calibration__deltas">
                        已学偏移：左右 {(calibration.dx * 100).toFixed(2)}% · 上下{' '}
                        {(calibration.dy * 100).toFixed(2)}% · 宽{' '}
                        {(calibration.dw * 100).toFixed(2)}% · 高{' '}
                        {(calibration.dh * 100).toFixed(2)}%
                      </span>
                    )}
                  </div>
                  {active ? (
                    <div className="row gap-8">
                      <span className="chip chip--green">已激活</span>
                      <button
                        className="btn btn--ghost btn--sm"
                        disabled={learningBusyId !== null}
                        title="停用这项校准，之后按 3 对样本自动学习"
                        onClick={() => void deactivateLearning(candidate.notebookId)}
                      >
                        {learningBusyId === candidate.notebookId ? (
                          <LoaderCircle className="spinner" />
                        ) : null}
                        停用
                      </button>
                    </div>
                  ) : (
                    <button
                      className="btn btn--soft btn--sm"
                      disabled={!canLearn || learningBusyId !== null}
                      title={
                        canLearn
                          ? '用现有 2 对以上样本立即学习；下次识别/截图校验自动应用'
                          : '至少需要 2 对“自动框→人工框”样本'
                      }
                      onClick={() => void activateLearning(candidate.notebookId)}
                    >
                      {learningBusyId === candidate.notebookId ? (
                        <LoaderCircle className="spinner" />
                      ) : (
                        <WandSparkles />
                      )}
                      立即学习并应用
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>
        <div className="row gap-8" style={{ marginTop: 12 }}>
          <button
            className="btn btn--soft btn--sm"
            onClick={() => void exportLearning()}
            disabled={learningBusy || (learning?.total ?? 0) === 0}
          >
            {learningBusy ? <LoaderCircle className="spinner" /> : <Download />}
            导出学习数据（JSON）
          </button>
          <span className="field__hint">可用于离线分析，或以后训练更贴合你教材的定位模型。</span>
        </div>
      </section>

      <section className="settings-card card about-card">
        <div className="about-mark">
          <WandSparkles />
        </div>
        <div className="grow">
          <h2>ATLAS <span className="chip">v{appInfo?.version ?? '1.0.0'}</span></h2>
          <p>把纸张，变成脉络。拍照笔记、理科题目与英语阅读，一次整理成可复习的 Word 笔记与思维导图。</p>
          <div className="about-meta">
            <span>
              <Info />
              Electron {appInfo?.electron ?? '—'} · Chromium {appInfo?.chrome ?? '—'}
            </span>
            <span>
              <Keyboard />
              Ctrl / ⌘ + N 新建笔记
            </span>
            <span>
              <Clock3 />
              数据保存在本机，API Key 使用系统加密
            </span>
          </div>
        </div>
      </section>
    </div>
  );
}
