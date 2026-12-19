/**
 * Self-contained instant Electron boot splash ("Emerald Ignition") displayed
 * immediately on app launch while the local Node BFF initializes in parallel.
 * Zero external requests, sandbox-safe, pure CSS + inline SVG.
 */
export function buildDesktopSplashDataUrl(): string {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Better Robinhood</title>
<style>
  *,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
  html,body{
    width:100%;height:100%;overflow:hidden;
    background:#090B0E;color:#F4F5F7;
    font-family:-apple-system,BlinkMacSystemFont,"Inter","SF Pro Display",system-ui,sans-serif;
    -webkit-font-smoothing:antialiased;
    user-select:none;
  }
  .stage{
    position:relative;width:100%;height:100%;
    display:flex;flex-direction:column;align-items:center;justify-content:center;
    overflow:hidden;
    background:radial-gradient(ellipse 68% 58% at 50% 46%, rgba(16,185,129,.12) 0%, rgba(11,16,18,.92) 56%, #080A0D 100%);
  }
  .grid{
    position:absolute;inset:-10%;
    background-image:
      linear-gradient(rgba(38,166,154,.07) 1px, transparent 1px),
      linear-gradient(90deg, rgba(38,166,154,.07) 1px, transparent 1px);
    background-size:44px 44px;
    mask-image:radial-gradient(circle at 50% 48%, rgba(0,0,0,.85) 0%, transparent 66%);
    -webkit-mask-image:radial-gradient(circle at 50% 48%, rgba(0,0,0,.85) 0%, transparent 66%);
    animation:gridPulse 5s ease-in-out infinite;
  }
  .aurora{
    position:absolute;width:540px;height:540px;border-radius:50%;
    background:radial-gradient(circle, rgba(16,185,129,.22) 0%, rgba(45,212,191,.07) 40%, transparent 70%);
    filter:blur(36px);
    animation:auroraDrift 6s ease-in-out infinite alternate;
    pointer-events:none;
  }
  .wave-wrap{
    position:absolute;width:min(820px, 92vw);height:210px;
    top:50%;left:50%;transform:translate(-50%,-56%);
    opacity:.72;pointer-events:none;
  }
  .wave-path{
    stroke-dasharray:1200;stroke-dashoffset:1200;
    animation:waveDraw 1.5s cubic-bezier(.22,1,.36,1) .12s forwards;
  }
  .candle{
    transform-origin:bottom;transform-box:fill-box;opacity:0;
    animation:candleRise .55s cubic-bezier(.16,1,.3,1) forwards;
  }
  .emblem-wrap{
    position:relative;width:156px;height:156px;
    display:flex;align-items:center;justify-content:center;
    margin-bottom:26px;
  }
  .ring{position:absolute;inset:0;pointer-events:none}
  .ring-cw{animation:spinCw 18s linear infinite}
  .ring-ccw{animation:spinCcw 12s linear infinite}
  .sonar{
    position:absolute;width:88px;height:88px;border-radius:24px;
    border:1.5px solid rgba(52,211,153,.55);
    animation:sonar 2.1s cubic-bezier(0,.65,.35,1) infinite;
  }
  .sonar.s2{animation-delay:.7s}
  .badge{
    position:relative;width:86px;height:86px;border-radius:22px;overflow:hidden;
    box-shadow:0 0 0 1px rgba(52,211,153,.28), 0 18px 50px -12px rgba(16,185,129,.45);
    animation:badgePop .72s cubic-bezier(.16,1.18,.3,1) both;
  }
  .badge::after{
    content:"";position:absolute;inset:-40% -60%;
    background:linear-gradient(115deg, transparent 36%, rgba(236,253,245,.42) 50%, transparent 64%);
    transform:translateX(-110%);
    animation:sheen 1.8s ease-in-out .35s infinite;
  }
  .spine-glow{
    stroke-dasharray:40;stroke-dashoffset:40;
    animation:spineDraw .75s cubic-bezier(.22,1,.36,1) .2s forwards;
  }
  .title{
    font-size:21px;font-weight:750;letter-spacing:.26em;text-indent:.26em;
    background:linear-gradient(90deg,#94A3B8 0%,#F4F5F7 32%,#6EE7B7 50%,#F4F5F7 68%,#94A3B8 100%);
    background-size:220% 100%;
    -webkit-background-clip:text;background-clip:text;color:transparent;
    animation:fadeUp .55s cubic-bezier(.16,1,.3,1) .18s both, shimmer 2.8s linear infinite;
  }
  .subtitle{
    margin-top:7px;font-size:10.5px;letter-spacing:.28em;text-indent:.28em;
    color:#7D8694;font-weight:600;
    animation:fadeUp .55s cubic-bezier(.16,1,.3,1) .28s both;
  }
  .bar-track{
    margin-top:24px;width:248px;height:2.5px;border-radius:99px;
    background:rgba(255,255,255,.07);overflow:hidden;position:relative;
    animation:fadeUp .55s cubic-bezier(.16,1,.3,1) .34s both;
  }
  .bar-fill{
    position:absolute;inset:0 auto 0 0;width:58%;border-radius:99px;
    background:linear-gradient(90deg, rgba(16,185,129,.25), #10B981 65%, #A7F3D0 100%);
    box-shadow:0 0 14px rgba(52,211,153,.85);
    animation:barSlide 1.5s cubic-bezier(.4,0,.2,1) infinite;
  }
  .status{
    margin-top:14px;display:flex;align-items:center;gap:8px;
    font-family:ui-monospace,"SFMono-Regular","JetBrains Mono",Menlo,monospace;
    font-size:10.5px;letter-spacing:.12em;color:#8F98A6;
    animation:fadeUp .55s cubic-bezier(.16,1,.3,1) .4s both;
  }
  .dot{
    width:6px;height:6px;border-radius:50%;background:#10B981;
    box-shadow:0 0 10px #10B981;
    animation:dotBlink 1.1s ease-in-out infinite;
  }
  @keyframes spinCw{to{transform:rotate(360deg)}}
  @keyframes spinCcw{to{transform:rotate(-360deg)}}
  @keyframes sonar{0%{transform:scale(.95);opacity:.65}100%{transform:scale(1.88);opacity:0}}
  @keyframes badgePop{0%{transform:scale(.72);opacity:0}100%{transform:scale(1);opacity:1}}
  @keyframes spineDraw{to{stroke-dashoffset:0}}
  @keyframes sheen{0%{transform:translateX(-115%)}55%,100%{transform:translateX(125%)}}
  @keyframes waveDraw{to{stroke-dashoffset:0}}
  @keyframes candleRise{0%{transform:scaleY(.15);opacity:0}100%{transform:scaleY(1);opacity:.72}}
  @keyframes fadeUp{0%{transform:translateY(10px);opacity:0}100%{transform:translateY(0);opacity:1}}
  @keyframes shimmer{0%{background-position:120% 0}100%{background-position:-100% 0}}
  @keyframes barSlide{0%{left:-45%;width:45%}60%{left:42%;width:58%}100%{left:105%;width:35%}}
  @keyframes dotBlink{0%,100%{opacity:1}50%{opacity:.3}}
  @keyframes auroraDrift{0%{transform:translate(-18px,-12px) scale(.96)}100%{transform:translate(20px,14px) scale(1.08)}}
  @keyframes gridPulse{0%,100%{opacity:.55}50%{opacity:.9}}
</style>
</head>
<body>
  <div class="stage">
    <div class="grid"></div>
    <div class="aurora"></div>

    <svg class="wave-wrap" viewBox="0 0 820 210" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="wl" x1="0" y1="0" x2="820" y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#10B981" stop-opacity="0" />
          <stop offset="22%" stop-color="#10B981" stop-opacity="0.55" />
          <stop offset="52%" stop-color="#6EE7B7" stop-opacity="0.95" />
          <stop offset="80%" stop-color="#2DD4BF" stop-opacity="0.55" />
          <stop offset="100%" stop-color="#2DD4BF" stop-opacity="0" />
        </linearGradient>
      </defs>
      <g opacity="0.28">
        <rect class="candle" x="95" y="138" width="5" height="24" rx="1.5" fill="#10B981" style="animation-delay:.08s" />
        <rect class="candle" x="135" y="126" width="5" height="32" rx="1.5" fill="#10B981" style="animation-delay:.14s" />
        <rect class="candle" x="175" y="132" width="5" height="20" rx="1.5" fill="#D1594D" style="animation-delay:.20s" />
        <rect class="candle" x="215" y="108" width="5" height="38" rx="1.5" fill="#10B981" style="animation-delay:.26s" />
        <rect class="candle" x="255" y="96" width="5" height="30" rx="1.5" fill="#10B981" style="animation-delay:.32s" />
        <rect class="candle" x="560" y="92" width="5" height="34" rx="1.5" fill="#10B981" style="animation-delay:.38s" />
        <rect class="candle" x="600" y="76" width="5" height="40" rx="1.5" fill="#10B981" style="animation-delay:.44s" />
        <rect class="candle" x="640" y="84" width="5" height="22" rx="1.5" fill="#D1594D" style="animation-delay:.50s" />
        <rect class="candle" x="680" y="60" width="5" height="44" rx="1.5" fill="#2DD4BF" style="animation-delay:.56s" />
        <rect class="candle" x="720" y="48" width="5" height="38" rx="1.5" fill="#6EE7B7" style="animation-delay:.62s" />
      </g>
      <path class="wave-path" d="M 10 164 C 95 162, 130 132, 195 138 C 255 144, 295 96, 355 104 C 415 112, 445 78, 505 84 C 565 90, 610 56, 680 62 C 735 66, 772 34, 812 28" stroke="url(#wl)" stroke-width="2" stroke-linecap="round" />
    </svg>

    <div class="emblem-wrap">
      <div class="sonar"></div>
      <div class="sonar s2"></div>
      <svg class="ring ring-cw" viewBox="0 0 156 156" fill="none">
        <circle cx="78" cy="78" r="72" stroke="rgba(52,211,153,0.22)" stroke-width="1" stroke-dasharray="6 9" />
        <circle cx="78" cy="6" r="2.2" fill="#6EE7B7" />
      </svg>
      <svg class="ring ring-ccw" viewBox="0 0 156 156" fill="none">
        <circle cx="78" cy="78" r="59" stroke="rgba(45,212,191,0.32)" stroke-width="1.25" stroke-dasharray="36 62 18 70" stroke-linecap="round" />
      </svg>
      <div class="badge">
        <svg width="86" height="86" viewBox="0 0 32 32" fill="none">
          <defs>
            <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#17221E"/><stop offset="100%" stop-color="#0A0E0D"/></linearGradient>
            <radialGradient id="gl" cx="76%" cy="22%" r="58%"><stop offset="0%" stop-color="#10B981" stop-opacity="0.35"/><stop offset="100%" stop-color="#10B981" stop-opacity="0"/></radialGradient>
            <linearGradient id="up" x1="16%" y1="84%" x2="86%" y2="12%"><stop offset="0%" stop-color="#059669"/><stop offset="48%" stop-color="#10B981"/><stop offset="100%" stop-color="#6EE7B7"/></linearGradient>
            <linearGradient id="lo" x1="20%" y1="85%" x2="85%" y2="18%"><stop offset="0%" stop-color="#0C5950"/><stop offset="55%" stop-color="#0F8A7B"/><stop offset="100%" stop-color="#2DD4BF"/></linearGradient>
            <linearGradient id="sp" x1="0%" y1="100%" x2="100%" y2="0%"><stop offset="0%" stop-color="#10B981"/><stop offset="55%" stop-color="#A7F3D0"/><stop offset="100%" stop-color="#ECFDF5"/></linearGradient>
          </defs>
          <rect x="0.5" y="0.5" width="31" height="31" rx="7.5" fill="url(#bg)" stroke="#234237" stroke-width="1"/>
          <rect x="1" y="1" width="30" height="30" rx="7" fill="url(#gl)"/>
          <path d="M9.6 21.8 C8.5 18.0, 9.7 14.0, 12.6 11.1 L12.0 13.7 L14.5 9.8 C17.4 7.7, 21.0 6.6, 25.0 6.8 C21.8 10.6, 16.4 15.8, 10.2 22.0 Z" fill="url(#up)"/>
          <path d="M25.0 6.8 C24.8 11.7, 23.0 15.9, 19.8 18.8 L17.3 18.1 L18.4 20.0 C15.8 21.8, 13.0 22.6, 10.2 22.2 C16.4 16.0, 21.8 10.8, 25.0 6.8 Z" fill="url(#lo)"/>
          <path d="M6.4 24.7 C6.0 25.1, 6.9 26.0, 7.3 25.6 L24.2 7.8 C24.4 7.6, 24.2 7.4, 24.0 7.6 Z" fill="url(#sp)"/>
          <path class="spine-glow" d="M6.8 25.2 L24.1 7.7" stroke="#ECFDF5" stroke-width="0.9" stroke-linecap="round"/>
        </svg>
      </div>
    </div>

    <div class="title">BETTER ROBINHOOD</div>
    <div class="subtitle">OPTIONS &amp; SHARES WORKSTATION</div>

    <div class="bar-track"><div class="bar-fill"></div></div>
    <div class="status"><span class="dot"></span><span>IGNITING LOCAL ENGINE</span></div>
  </div>
</body>
</html>`;

  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
