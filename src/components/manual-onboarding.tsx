'use client';

import { useEffect, useState } from 'react';

const STORAGE_KEY = 'stock.manual.onboarding.dismissed.v1';

export function hasDismissedManualOnboarding(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return window.localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function setDismissedManualOnboarding(dismissed: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (dismissed) window.localStorage.setItem(STORAGE_KEY, '1');
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage quota / private-mode restrictions.
  }
}

const STEPS = [
  {
    badge: '第 1 步 · 建池',
    title: '添加任意 A 股，云端自动同步',
    desc: '在左侧输入股票代码或简称（如 002199、300502），一键加入你的专属画线池。你画的每一条线都会自动保存到云端，换电脑或刷新页面都不会丢。',
    bullets: [
      '支持全部 5,500+ 沪深京 A 股不复权日线，盘后自动更新最新 K 线',
      '点左侧标的旁的「↑」可置顶重点股，点「×」可随时移出',
      '完全独立于自动算尺引擎，只保存你亲手画的静态价位线',
    ],
  },
  {
    badge: '第 2 步 · 画线',
    title: '点两下出标准大格，拖线秒调价',
    desc: '不用手算价格，也不用反复删重画：最常用「两点定大格」点高点+低点直接出格；画好后直接按住图上任意线上下拖动微调，画错随时点「撤销」。',
    bullets: [
      '两点定大格（推荐）：依次点波段高点与低点（自动磁吸影线），一键生成上沿实线 + 6 橙点 50% 中轴 + 下沿蓝线',
      '一键扩格：画好一格后点「↑盖1层 / ↓延1层」，按等比格距直接往上或往下盖楼',
      '自由单线与改删：切「单加一条线」可补实线/蓝线/橙点；点图上任意线条即可原地改样式或点「×」删除',
    ],
  },
  {
    badge: '第 3 步 · 演示',
    title: '逐日盲测检验，一键进「纯净演示」',
    desc: '画完线后可以直接用键盘 ← / → 逐日翻看 K 线走势，验证提前画好的线到底准不准；要给别人看或录屏时，点右上角「纯净演示视图」瞬间隐藏所有编辑按钮。',
    bullets: [
      '键盘 ← / → 或点击图上「上一日 / 下一日」无缝逐日复盘',
      '「纯净演示视图」只保留左侧股票池 + 纯净 K 线 + 你的画线与备注，干净利落不露算法',
      '随时点顶部「? 使用说明」可再次打开本演示指南',
    ],
  },
] as const;

function StepIllustration({ step }: { step: number }) {
  if (step === 0) {
    return (
      <svg
        viewBox="0 0 420 170"
        className="ms-ob-svg"
        aria-hidden="true"
      >
        <rect x="6" y="6" width="408" height="158" rx="10" fill="#f8fafc" stroke="#e2e8f0" />
        {/* Left sidebar card */}
        <rect x="20" y="20" width="150" height="130" rx="8" fill="#ffffff" stroke="#cbd5e1" />
        <rect x="30" y="32" width="90" height="22" rx="5" fill="#f1f5f9" stroke="#93c5fd" strokeWidth="1.5" />
        <text x="38" y="46" fontSize="10" fill="#1e293b">002199</text>
        <rect x="124" y="32" width="36" height="22" rx="5" fill="#1d4ed8" />
        <text x="132" y="46" fontSize="10" fontWeight="600" fill="#ffffff">添加</text>
        {/* Stock item */}
        <rect x="30" y="64" width="130" height="34" rx="6" fill="#eff6ff" stroke="#93c5fd" />
        <text x="39" y="79" fontSize="11" fontWeight="600" fill="#0f172a">东晶电子</text>
        <text x="39" y="92" fontSize="9" fill="#64748b">002199</text>
        <rect x="122" y="72" width="30" height="16" rx="8" fill="#dbeafe" />
        <text x="129" y="83" fontSize="9" fontWeight="600" fill="#1d4ed8">3线</text>
        <rect x="30" y="106" width="130" height="28" rx="6" fill="#f8fafc" stroke="#e2e8f0" />
        <text x="39" y="123" fontSize="10" fill="#64748b">新易盛 · 300502</text>
        {/* Arrow to cloud */}
        <path d="M182 85 L224 85" stroke="#3b82f6" strokeWidth="2" strokeDasharray="4 3" />
        <polygon points="224,80 234,85 224,90" fill="#3b82f6" />
        {/* Right cloud sync card */}
        <rect x="242" y="28" width="156" height="114" rx="8" fill="#ffffff" stroke="#cbd5e1" />
        <rect x="256" y="42" width="88" height="20" rx="10" fill="#ecfdf5" stroke="#a7f3d0" />
        <text x="266" y="55" fontSize="10" fontWeight="600" fill="#047857">✓ 云端已同步</text>
        <text x="256" y="80" fontSize="11" fontWeight="600" fill="#0f172a">独立只存静态价位</text>
        <text x="256" y="98" fontSize="9.5" fill="#64748b">• 不含自动算尺公式源码</text>
        <text x="256" y="114" fontSize="9.5" fill="#64748b">• 多电脑打开实时同步</text>
        <text x="256" y="130" fontSize="9.5" fill="#64748b">• 每日盘后自动续接新 K 线</text>
      </svg>
    );
  }
  if (step === 1) {
    return (
      <svg
        viewBox="0 0 420 170"
        className="ms-ob-svg"
        aria-hidden="true"
      >
        <rect x="6" y="6" width="408" height="158" rx="10" fill="#fcfdff" stroke="#e2e8f0" />
        {/* Grid lines */}
        <line x1="26" y1="42" x2="310" y2="42" stroke="#475569" strokeWidth="1.6" />
        <text x="318" y="46" fontSize="10.5" fontWeight="600" fill="#334155">上沿 11.01</text>
        {/* 6 orange dots */}
        {[50, 96, 142, 188, 234, 280].map((cx) => (
          <circle key={cx} cx={cx} cy="86" r="4" fill="#ea580c" stroke="#ffffff" strokeWidth="1.3" />
        ))}
        <text x="318" y="90" fontSize="10.5" fontWeight="600" fill="#c2410c">50% 9.79</text>
        {/* Bottom blue accent line */}
        <line x1="26" y1="130" x2="310" y2="130" stroke="#1d4ed8" strokeWidth="2" />
        <text x="318" y="134" fontSize="10.5" fontWeight="600" fill="#1d4ed8">下沿 8.70</text>
        {/* Sample candles */}
        {[
          [60, 82, 108, 86, 102, false],
          [90, 62, 92, 86, 68, true],
          [120, 42, 74, 68, 48, true],
          [150, 48, 88, 52, 82, false],
          [180, 74, 114, 80, 108, false],
          [210, 96, 130, 104, 124, false],
          [240, 108, 130, 124, 114, true],
          [270, 98, 122, 114, 104, true],
        ].map(([cx, h, l, o, c, rise], idx) => {
          const color = rise ? '#d63638' : '#0d9468';
          return (
            <g key={idx}>
              <line x1={Number(cx)} x2={Number(cx)} y1={Number(h)} y2={Number(l)} stroke={color} strokeWidth="1.3" />
              <rect
                x={Number(cx) - 4}
                y={Math.min(Number(o), Number(c))}
                width="8"
                height={Math.max(3, Math.abs(Number(o) - Number(c)))}
                fill={color}
              />
            </g>
          );
        })}
        {/* Point 1 & Point 2 callouts */}
        <circle cx="120" cy="42" r="6" fill="none" stroke="#1d4ed8" strokeWidth="2" />
        <rect x="130" y="17" width="76" height="18" rx="9" fill="#1d4ed8" />
        <text x="139" y="29" fontSize="9.5" fontWeight="600" fill="#ffffff">① 点高点</text>
        <circle cx="210" cy="130" r="6" fill="none" stroke="#1d4ed8" strokeWidth="2" />
        <rect x="130" y="137" width="76" height="18" rx="9" fill="#1d4ed8" />
        <text x="139" y="149" fontSize="9.5" fontWeight="600" fill="#ffffff">② 点低点</text>
        {/* Drag badge */}
        <rect x="26" y="119" width="52" height="18" rx="9" fill="#0f172a" opacity="0.88" />
        <text x="33" y="131" fontSize="9" fontWeight="600" fill="#ffffff">↕ 可拖拽</text>
      </svg>
    );
  }
  return (
    <svg
      viewBox="0 0 420 170"
      className="ms-ob-svg"
      aria-hidden="true"
    >
      <rect x="6" y="6" width="408" height="158" rx="10" fill="#f8fafc" stroke="#e2e8f0" />
      {/* Top presentation bar */}
      <rect x="20" y="18" width="380" height="32" rx="7" fill="#ffffff" stroke="#cbd5e1" />
      <text x="32" y="38" fontSize="11" fontWeight="600" fill="#0f172a">东晶电子 002199</text>
      <rect x="296" y="23" width="94" height="22" rx="6" fill="#0f172a" />
      <text x="307" y="37" fontSize="10" fontWeight="600" fill="#ffffff">纯净演示视图</text>
      {/* Replay strip */}
      <rect x="20" y="58" width="380" height="28" rx="7" fill="#eef5ff" stroke="#bfdbfe" />
      <rect x="28" y="63" width="84" height="18" rx="4" fill="#ffffff" stroke="#93c5fd" />
      <text x="36" y="75" fontSize="9.5" fontWeight="600" fill="#1d4ed8">← 上一个交易日</text>
      <text x="155" y="76" fontSize="10" fontWeight="600" fill="#1e293b">键盘 ← / → 连翻</text>
      <rect x="308" y="63" width="84" height="18" rx="4" fill="#ffffff" stroke="#93c5fd" />
      <text x="316" y="75" fontSize="9.5" fontWeight="600" fill="#1d4ed8">下一个交易日 →</text>
      {/* Clean chart preview */}
      <rect x="20" y="94" width="380" height="58" rx="7" fill="#ffffff" stroke="#e2e8f0" />
      <line x1="34" y1="108" x2="320" y2="108" stroke="#475569" strokeWidth="1.3" />
      {[60, 108, 156, 204, 252, 300].map((cx) => (
        <circle key={cx} cx={cx} cy="123" r="3.2" fill="#ea580c" />
      ))}
      <line x1="34" y1="138" x2="320" y2="138" stroke="#1d4ed8" strokeWidth="1.6" />
      <text x="330" y="126" fontSize="9.5" fontWeight="600" fill="#047857">无杂乱按钮</text>
      <text x="330" y="140" fontSize="9" fill="#64748b">适合录屏演示</text>
    </svg>
  );
}

export function ManualOnboardingModal({
  open,
  onClose,
  onTryDrawTwoPoint,
}: {
  open: boolean;
  onClose: () => void;
  onTryDrawTwoPoint?: () => void;
}) {
  const [step, setStep] = useState(0);
  const [dontShowAgain, setDontShowAgain] = useState(true);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDismissedManualOnboarding(dontShowAgain);
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, dontShowAgain, onClose]);

  if (!open) return null;
  const current = STEPS[step];
  const isLast = step === STEPS.length - 1;

  function finish(startTwoPoint = false) {
    setDismissedManualOnboarding(dontShowAgain);
    onClose();
    if (startTwoPoint) onTryDrawTwoPoint?.();
  }

  return (
    <div className="ms-ob-backdrop">
      <button
        type="button"
        className="ms-ob-scrim"
        aria-label="关闭使用说明"
        onClick={() => finish(false)}
      />
      <dialog open className="ms-ob-modal" aria-labelledby="ms-ob-title">
        <div className="ms-ob-header">
          <div className="ms-ob-step-tabs">
            {STEPS.map((s, idx) => (
              <button
                key={s.badge}
                type="button"
                className={`ms-ob-step-pill${idx === step ? ' ms-ob-step-pill-active' : ''}`}
                onClick={() => setStep(idx)}
              >
                {s.badge}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="ms-ob-close"
            aria-label="关闭使用说明"
            onClick={() => finish(false)}
          >
            ×
          </button>
        </div>

        <div className="ms-ob-body">
          <StepIllustration step={step} />
          <h3 id="ms-ob-title">{current.title}</h3>
          <p className="ms-ob-desc">{current.desc}</p>
          <ul className="ms-ob-list">
            {current.bullets.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>

        <div className="ms-ob-footer">
          <label className="ms-ob-check">
            <input
              type="checkbox"
              checked={dontShowAgain}
              onChange={(e) => setDontShowAgain(e.target.checked)}
            />
            下次不再自动弹出（随时可点右上角「? 使用说明」重看）
          </label>
          <div className="ms-ob-actions">
            {step > 0 && (
              <button
                type="button"
                className="ms-ob-btn-ghost"
                onClick={() => setStep((s) => Math.max(0, s - 1))}
              >
                上一步
              </button>
            )}
            {!isLast ? (
              <button
                type="button"
                className="ms-ob-btn-primary"
                onClick={() => setStep((s) => Math.min(STEPS.length - 1, s + 1))}
              >
                下一步 →
              </button>
            ) : (
              <button
                type="button"
                className="ms-ob-btn-primary"
                onClick={() => finish(true)}
              >
                开始上手画线
              </button>
            )}
          </div>
        </div>
      </dialog>
    </div>
  );
}
