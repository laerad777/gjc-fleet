/** Self-contained dashboard page served by `gjc-fleet ui`; no external assets. */
export const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#07080c">
<title>GJC Fleet Dashboard</title>
<style>
:root{
	--bg:#07080c;--panel:rgba(255,255,255,.035);--panel-hi:rgba(255,255,255,.06);
	--line:rgba(255,255,255,.07);--line-hi:rgba(255,255,255,.14);
	--text:#eceef3;--sub:#d0d6e2;--dim:#c0cada;
	--mint:#5eead4;--sky:#7dd3fc;--violet:#c4b5fd;--amber:#fbbf24;--rose:#fda4af;
	--ease:cubic-bezier(.22,1,.36,1);
}
*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}
html{background:var(--bg)}
body{
	font-family:"Pretendard Variable",Pretendard,-apple-system,BlinkMacSystemFont,"SF Pro Display","Segoe UI",Roboto,sans-serif;
	color:var(--text);min-height:100vh;line-height:1.45;-webkit-font-smoothing:antialiased;
	padding:calc(18px + env(safe-area-inset-top)) 16px calc(40px + env(safe-area-inset-bottom));
	overflow-x:hidden;
}
.aurora{position:fixed;inset:0;z-index:-1;overflow:hidden;pointer-events:none}
.aurora i{position:absolute;border-radius:50%;filter:blur(90px);opacity:.34;will-change:transform}
.aurora i:nth-child(1){width:460px;height:460px;left:-140px;top:-160px;background:#2dd4bf;animation:drift1 22s ease-in-out infinite alternate}
.aurora i:nth-child(2){width:520px;height:520px;right:-200px;top:120px;background:#6366f1;animation:drift2 28s ease-in-out infinite alternate}
.aurora i:nth-child(3){width:380px;height:380px;left:20%;bottom:-220px;background:#0ea5e9;opacity:.2;animation:drift3 32s ease-in-out infinite alternate}
.aurora::after{content:"";position:absolute;inset:0;
	background-image:linear-gradient(var(--line) 1px,transparent 1px),linear-gradient(90deg,var(--line) 1px,transparent 1px);
	background-size:44px 44px;opacity:.35;
	-webkit-mask-image:radial-gradient(ellipse at 50% 0%,#000 0%,transparent 70%);mask-image:radial-gradient(ellipse at 50% 0%,#000 0%,transparent 70%)}
@keyframes drift1{to{transform:translate(120px,90px) scale(1.15)}}
@keyframes drift2{to{transform:translate(-140px,-60px) scale(.9)}}
@keyframes drift3{to{transform:translate(90px,-120px) scale(1.2)}}

.wrap{max-width:860px;margin:0 auto}
.rise{opacity:0;transform:translateY(14px);animation:rise .7s var(--ease) forwards;animation-delay:calc(var(--i,0) * 60ms)}
@keyframes rise{to{opacity:1;transform:none}}

header{display:flex;align-items:center;justify-content:space-between;margin-bottom:22px}
.brand{display:flex;align-items:center;gap:12px}
.mark{width:38px;height:38px;border-radius:12px;display:grid;place-items:center;
	background:linear-gradient(140deg,rgba(94,234,212,.22),rgba(167,139,250,.22));
	border:1px solid var(--line-hi);box-shadow:0 0 24px rgba(94,234,212,.18),inset 0 1px 0 rgba(255,255,255,.12)}
.mark svg{width:20px;height:20px}
.mark circle{animation:blink 2.4s ease-in-out infinite}
.mark circle:nth-of-type(2){animation-delay:.4s}.mark circle:nth-of-type(3){animation-delay:.8s}
@keyframes blink{0%,100%{opacity:1}50%{opacity:.35}}
h1{font-size:19px;font-weight:700;letter-spacing:-.03em}
.tagline{font-size:11.5px;color:var(--sub);letter-spacing:.02em}
.live{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--sub);font-variant-numeric:tabular-nums;
	padding:7px 12px;border-radius:999px;background:var(--panel);border:1px solid var(--line);
	backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);transition:border-color .4s,color .4s}
.dot{position:relative;width:7px;height:7px;border-radius:50%;background:var(--mint)}
.dot::after{content:"";position:absolute;inset:-4px;border-radius:50%;border:1px solid var(--mint);animation:ping 1.8s var(--ease) infinite}
@keyframes ping{0%{transform:scale(.6);opacity:.9}100%{transform:scale(2.1);opacity:0}}
.live.down{color:var(--rose);border-color:rgba(251,113,133,.35)}
.live.down .dot{background:var(--rose)}.live.down .dot::after{border-color:var(--rose)}

.glass{background:var(--panel);border:1px solid var(--line);border-radius:18px;
	backdrop-filter:blur(18px) saturate(140%);-webkit-backdrop-filter:blur(18px) saturate(140%);
	box-shadow:inset 0 1px 0 rgba(255,255,255,.05);transition:transform .35s var(--ease),border-color .35s,background .35s}
@media(hover:hover){.glass:hover{transform:translateY(-2px);border-color:var(--line-hi);background:var(--panel-hi)}}

.runtime{position:relative;padding:18px;margin-bottom:14px;overflow:hidden}
.runtime::before{content:"";position:absolute;inset:0;border-radius:inherit;padding:1px;
	background:conic-gradient(from var(--a,0deg),transparent 0 62%,rgba(94,234,212,.75),rgba(167,139,250,.75),transparent 92%);
	-webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask-composite:exclude;
	animation:spin 7s linear infinite;pointer-events:none}
@property --a{syntax:"<angle>";inherits:false;initial-value:0deg}
@keyframes spin{to{--a:360deg}}
.eyebrow{font-size:10.5px;font-weight:600;letter-spacing:.14em;text-transform:uppercase;color:var(--sub)}
.rt-row{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;margin:6px 0 14px}
.rt-ver{font-size:26px;font-weight:700;letter-spacing:-.035em;
	background:linear-gradient(90deg,#fff,var(--mint) 60%,var(--violet));-webkit-background-clip:text;background-clip:text;color:transparent}
.rt-age{font-size:11.5px;color:var(--dim);font-variant-numeric:tabular-nums;white-space:nowrap}
.chips{display:flex;flex-wrap:wrap;gap:8px}
.chip{display:inline-flex;align-items:center;gap:7px;font-size:12px;font-weight:550;padding:6px 11px;border-radius:999px;
	border:1px solid var(--line);background:rgba(255,255,255,.03);color:var(--sub);transition:color .4s,border-color .4s,background .4s}
.chip b{width:6px;height:6px;border-radius:50%;background:currentColor;box-shadow:0 0 10px currentColor}
.chip.ok{color:var(--mint);border-color:rgba(94,234,212,.28);background:rgba(94,234,212,.07)}
.chip.warn{color:var(--amber);border-color:rgba(251,191,36,.28);background:rgba(251,191,36,.07)}
.chip.bad{color:var(--rose);border-color:rgba(251,113,133,.3);background:rgba(251,113,133,.07)}
.chip.info{color:var(--sky);border-color:rgba(125,211,252,.28);background:rgba(125,211,252,.07)}

.metrics{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:28px}
.metric{padding:14px 14px 13px;position:relative;overflow:hidden}
.metric::after{content:"";position:absolute;left:14px;right:14px;bottom:0;height:2px;border-radius:2px;background:var(--c,var(--line-hi));opacity:.7;
	transform:scaleX(0);transform-origin:left;animation:grow 1s var(--ease) forwards;animation-delay:calc(var(--i,0) * 60ms + .25s)}
@keyframes grow{to{transform:scaleX(1)}}
.metric .k{font-size:11.5px;color:var(--sub);margin-bottom:6px}
.metric .v{font-size:27px;font-weight:700;letter-spacing:-.04em;font-variant-numeric:tabular-nums;color:var(--c,var(--text))}
.metric .v small{font-size:14px;font-weight:500;color:var(--dim);letter-spacing:0}
.bump{animation:bump .5s var(--ease)}
@keyframes bump{40%{transform:scale(1.12)}}

.sec{display:flex;align-items:baseline;justify-content:space-between;margin:0 2px 11px}
h2{font-size:14px;font-weight:650;letter-spacing:-.01em}
.count{font-size:11.5px;color:var(--dim);font-variant-numeric:tabular-nums}
.list{display:grid;gap:10px;margin-bottom:28px}
@media(min-width:680px){.list.nodes{grid-template-columns:1fr 1fr}}

.node{padding:15px 16px}
.node-top{display:flex;align-items:center;gap:12px;margin-bottom:13px}
.os{width:36px;height:36px;flex:none;border-radius:11px;display:grid;place-items:center;font-size:11px;font-weight:700;letter-spacing:.04em;
	color:var(--text);background:linear-gradient(140deg,rgba(125,211,252,.18),rgba(167,139,250,.14));border:1px solid var(--line-hi)}
.node-id{font-size:14.5px;font-weight:650;letter-spacing:-.02em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.node-sub{font-size:11.5px;color:var(--sub);font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.node-top .chip{margin-left:auto;flex:none;padding:4px 9px;font-size:11px}
.flags{display:flex;gap:14px;font-size:11.5px;color:var(--sub);margin-bottom:11px}
.flags span{display:inline-flex;align-items:center;gap:5px}
.flags i{width:5px;height:5px;border-radius:50%;background:var(--dim)}
.flags .y{color:var(--text)}.flags .y i{background:var(--mint);box-shadow:0 0 8px var(--mint)}
.flags .n i{background:var(--rose)}
.slots{display:flex;align-items:center;gap:10px}
.bar{flex:1;height:5px;border-radius:5px;background:rgba(255,255,255,.07);overflow:hidden}
.bar u{display:block;height:100%;width:0;border-radius:inherit;text-decoration:none;
	background:linear-gradient(90deg,var(--mint),var(--sky),var(--violet));background-size:200% 100%;
	transition:width .9s var(--ease);animation:flow 2.4s linear infinite}
@keyframes flow{to{background-position:-200% 0}}
.slots em{font-style:normal;font-size:11.5px;color:var(--sub);font-variant-numeric:tabular-nums}

.task{padding:13px 16px;display:flex;align-items:center;gap:12px}
.task-main{min-width:0;flex:1}
.task-key{font-size:13.5px;font-weight:600;letter-spacing:-.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.task-sub{font-size:11.5px;color:var(--sub);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.task-sub code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--dim)}
.spin{width:10px;height:10px;border-radius:50%;border:1.5px solid currentColor;border-top-color:transparent;animation:rot .8s linear infinite}
@keyframes rot{to{transform:rotate(360deg)}}

.empty{padding:26px 16px;text-align:center;font-size:12.5px;color:var(--dim);border:1px dashed var(--line-hi);border-radius:18px}
.skel{height:76px;border-radius:18px;background:linear-gradient(100deg,var(--panel) 30%,var(--panel-hi) 50%,var(--panel) 70%);background-size:300% 100%;animation:shimmer 1.6s linear infinite}
@keyframes shimmer{to{background-position:-300% 0}}
.stale main{opacity:1;filter:saturate(.4);transition:opacity .5s,filter .5s}
footer{text-align:center;font-size:11px;color:var(--dim)}
@media(max-width:380px){.metric .v{font-size:23px}.rt-ver{font-size:22px}}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}}

.wrap{max-width:960px}
.runtime{padding:16px 18px;margin-bottom:22px}
.rt-row{margin:4px 0 12px}
.card{padding:16px}
.note{font-size:11.5px;color:var(--dim);margin-top:10px;line-height:1.5}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}

/* pipeline */
.pipe{padding:20px 12px 16px;margin-bottom:12px}
.flow{display:grid;grid-template-columns:repeat(7,1fr);position:relative}
.flow::before,.flow::after{content:"";position:absolute;top:18px;left:7.14%;right:7.14%;height:2px;border-radius:2px}
.flow::before{background:var(--line-hi)}
.flow::after{background:repeating-linear-gradient(90deg,var(--mint) 0 7px,transparent 7px 16px);background-size:16px 100%;opacity:0;transition:opacity .5s;animation:dash .7s linear infinite}
.flow.busy::after{opacity:.9}
@keyframes dash{to{background-position:16px 0}}
.st{display:flex;flex-direction:column;align-items:center;gap:5px;position:relative;z-index:1;min-width:0}
.st .n{width:38px;height:38px;border-radius:50%;display:grid;place-items:center;font-size:15px;font-weight:700;font-variant-numeric:tabular-nums;
	background:#0c0e14;border:1.5px solid var(--line-hi);color:var(--dim);transition:all .5s var(--ease)}
.st.seen .n{color:var(--text);border-color:rgba(94,234,212,.45)}
.st.on .n{color:#04110f;background:linear-gradient(140deg,var(--mint),var(--sky));border-color:transparent;animation:halo 1.8s ease-out infinite}
@keyframes halo{0%{box-shadow:0 0 0 0 rgba(94,234,212,.55)}100%{box-shadow:0 0 0 14px rgba(94,234,212,0)}}
.st .l{font-size:11.5px;font-weight:600;color:var(--sub)}
.st.on .l,.st.seen .l{color:var(--text)}
.st .r{font-size:10px;color:var(--dim);font-variant-numeric:tabular-nums}
.outcome{display:flex;flex-wrap:wrap;gap:7px;margin-top:16px;padding-top:14px;border-top:1px solid var(--line)}
.outcome .chip{padding:5px 10px;font-size:11.5px}
.chip.mute{color:var(--dim);border-color:var(--line);background:rgba(255,255,255,.03);opacity:1}

/* tasks */
.tk{padding:14px 16px;cursor:pointer}
.tk-head{display:flex;align-items:center;gap:10px}
.tk-key{flex:1;min-width:0;font-size:14px;font-weight:650;letter-spacing:-.015em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tk-head .chip{flex:none;padding:4px 9px;font-size:11px}
.tk-sub{font-size:11.5px;color:var(--sub);margin:3px 0 11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tk-sub b{color:var(--text);font-weight:600}
.steps{display:grid;grid-template-columns:repeat(7,1fr);gap:4px}
.steps i{height:5px;border-radius:3px;background:rgba(255,255,255,.08);transform-origin:left}
.steps i.done{background:linear-gradient(90deg,var(--mint),var(--sky));animation:fill .6s var(--ease) backwards;animation-delay:calc(var(--s) * 70ms)}
.steps i.now{background:var(--sky);animation:glow 1.1s ease-in-out infinite alternate}
.steps i.wait{background:var(--amber);opacity:.75}
.steps i.fail{background:var(--rose)}
@keyframes fill{from{transform:scaleX(0)}}
@keyframes glow{from{opacity:.35}to{opacity:1;box-shadow:0 0 10px var(--sky)}}
.steplabels{display:grid;grid-template-columns:repeat(7,1fr);gap:4px;margin-top:5px;font-size:9.5px;color:var(--dim);text-align:center;font-variant-numeric:tabular-nums}
.steplabels span.hit{color:var(--sub)}
.more{display:grid;grid-template-rows:0fr;transition:grid-template-rows .45s var(--ease)}
.more>div{overflow:hidden}
.tk.open .more{grid-template-rows:1fr}
.caret{flex:none;width:8px;height:8px;border-right:1.5px solid var(--dim);border-bottom:1.5px solid var(--dim);transform:rotate(45deg);transition:transform .35s var(--ease);margin:0 2px 3px 2px}
.tk.open .caret{transform:rotate(225deg);margin-bottom:-3px}
.blk{margin-top:14px;padding-top:12px;border-top:1px solid var(--line)}
.blk h3{font-size:10.5px;font-weight:600;letter-spacing:.12em;text-transform:uppercase;color:var(--sub);margin-bottom:8px}
.kv{display:grid;grid-template-columns:auto 1fr;gap:4px 12px;font-size:12px}
.kv dt{color:var(--dim)}.kv dd{color:var(--text);min-width:0;overflow-wrap:anywhere}
.tl{position:relative;padding-left:16px}
.tl::before{content:"";position:absolute;left:3px;top:6px;bottom:6px;width:1px;background:var(--line-hi)}
.tl li{list-style:none;position:relative;display:flex;gap:8px;align-items:baseline;font-size:12px;padding:3px 0}
.tl li::before{content:"";position:absolute;left:-16px;top:8px;width:7px;height:7px;border-radius:50%;background:#0c0e14;border:1.5px solid var(--dim)}
.tl li.key::before{border-color:var(--mint);background:var(--mint)}
.tl li.bad::before{border-color:var(--rose);background:var(--rose)}
.tl time{flex:none;color:var(--dim);font-size:11px;font-variant-numeric:tabular-nums}
.tl em{font-style:normal;color:var(--sub);min-width:0;overflow-wrap:anywhere}

/* nodes */
.nd{padding:15px 16px}
.nd-top{display:flex;align-items:center;gap:12px;margin-bottom:12px}
.nd-top .chip{margin-left:auto;flex:none;padding:4px 9px;font-size:11px}
.pips{display:flex;align-items:center;gap:6px;margin-bottom:10px}
.pips span{width:22px;height:8px;border-radius:4px;background:rgba(255,255,255,.09)}
.pips span.on{background:linear-gradient(90deg,var(--mint),var(--sky));box-shadow:0 0 10px rgba(94,234,212,.5);animation:glow 1.2s ease-in-out infinite alternate}
.pips em{font-style:normal;font-size:11.5px;color:var(--sub);margin-left:4px;font-variant-numeric:tabular-nums}
.hold{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px}
.hold .chip{padding:4px 9px;font-size:11px;max-width:100%}
.hold .chip span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:10px}
.stats div{background:rgba(255,255,255,.03);border:1px solid var(--line);border-radius:10px;padding:7px 9px}
.stats b{display:block;font-size:16px;font-weight:700;font-variant-numeric:tabular-nums;letter-spacing:-.02em}
.stats small{font-size:10.5px;color:var(--dim)}
.meta{font-size:11px;color:var(--dim);line-height:1.6;overflow-wrap:anywhere}
.meta b{color:var(--sub);font-weight:500}

/* sessions */
.tabs{display:flex;gap:6px;overflow-x:auto;margin-bottom:10px;padding-bottom:2px;scrollbar-width:none}
.tabs::-webkit-scrollbar{display:none}
.tabs button{flex:none;font:inherit;font-size:12px;font-weight:600;color:var(--sub);background:var(--panel);border:1px solid var(--line);
	border-radius:999px;padding:7px 12px;cursor:pointer;transition:all .3s var(--ease)}
.tabs button small{font-weight:500;color:var(--dim);margin-left:5px;font-variant-numeric:tabular-nums}
.tabs button.sel{color:#04110f;background:linear-gradient(140deg,var(--mint),var(--sky));border-color:transparent}
.tabs button.sel small{color:#04110f}
.ss{padding:11px 14px;display:flex;align-items:center;gap:11px}
.ss .lamp{flex:none;width:8px;height:8px;border-radius:50%;background:var(--dim)}
.ss.live .lamp{background:var(--sky)}
.ss.st-working .lamp{background:var(--mint);box-shadow:0 0 10px var(--mint);animation:blink 1.6s ease-in-out infinite}
.ss.st-waiting_workflow .lamp,.ss.st-waiting_answer .lamp,.ss.st-waiting_permission .lamp{background:#fbbf24;box-shadow:0 0 10px #fbbf24;animation:blink 1s ease-in-out infinite}
.ss.st-stale .lamp,.ss.st-unknown .lamp{background:#f59e0b;opacity:.55}
.adm{display:flex;align-items:center;gap:8px;margin-bottom:10px;font-size:12px;color:var(--sub)}
.adm i{flex:none;width:8px;height:8px;border-radius:50%;background:var(--dim)}
.adm.open i{background:var(--mint);box-shadow:0 0 8px var(--mint)}
.adm.hold i{background:#fbbf24}
.adm b{color:var(--text,#e5e7eb);font-weight:600}
.ss-main{flex:1;min-width:0}
.ss-cwd{font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;direction:rtl;text-align:left}
.ss-sub{font-size:11px;color:var(--sub);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ss-age{flex:none;font-size:11px;color:var(--dim);font-variant-numeric:tabular-nums}
.ss .chip{padding:3px 8px;font-size:10.5px}
.list{margin-bottom:26px}

/* resources */
.res{display:grid;gap:9px;margin-bottom:11px}
.res-row{display:grid;grid-template-columns:minmax(0,auto) minmax(0,1fr);align-items:baseline;gap:4px 10px;font-size:11.5px}
.res-row label{grid-area:1/1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.res-row label small{color:var(--dim)}
.res-row .bar{grid-area:2/1/3/3;flex:none;width:100%}
.res-row span{grid-area:1/2;text-align:right;overflow:hidden;text-overflow:ellipsis}
.res-row label{color:var(--sub)}
.res-row .bar u{background:linear-gradient(90deg,var(--mint),var(--sky));animation:none;transition:width .9s var(--ease),background .4s}
.res-row.warn .bar u{background:var(--amber)}
.res-row.hot .bar u{background:var(--rose)}
.res-row span{color:var(--text);font-variant-numeric:tabular-nums;white-space:nowrap}
.res-row span small{color:var(--dim)}
.settled .rise{animation:none;opacity:1;transform:none}
.settled .steps i.done{animation:none}
.fold{display:flex;align-items:center;gap:8px;width:100%;font:inherit;font-size:12px;font-weight:600;color:var(--sub);text-align:left;
	background:transparent;border:1px dashed var(--line-hi);border-radius:14px;padding:10px 14px;cursor:pointer;transition:color .3s,border-color .3s}
.fold:hover{color:var(--text);border-color:var(--sub)}
.fold .caret{margin-left:auto}
.fold.open .caret{transform:rotate(225deg);margin-bottom:-3px}
.folded{display:grid;grid-template-rows:0fr;transition:grid-template-rows .45s var(--ease)}
.folded>div{overflow:hidden;display:grid;gap:10px;min-width:0}
.fold.open+.folded{grid-template-rows:1fr}
.fold.open+.folded>div{padding-top:0}
.list{grid-template-columns:minmax(0,1fr)}
@media(min-width:680px){.list.nodes{grid-template-columns:repeat(2,minmax(0,1fr))}}
.folded{grid-template-columns:minmax(0,1fr);min-width:0}
.folded>div{grid-template-columns:minmax(0,1fr)}
.ss-title{font-size:13.5px;font-weight:600;letter-spacing:-.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ss-title.none{color:var(--dim);font-weight:500}
.tk-key{white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
</style>
</head>
<body>
<div class="aurora"><i></i><i></i><i></i></div>
<div class="wrap">
	<header class="rise">
		<div class="brand">
			<div class="mark"><svg viewBox="0 0 24 24" fill="none" stroke="#5eead4" stroke-width="1.4"><path d="M12 5 5 18M12 5l7 13M5 18h14" opacity=".5"/><circle cx="12" cy="5" r="2.2" fill="#5eead4" stroke="none"/><circle cx="5" cy="18" r="2.2" fill="#7dd3fc" stroke="none"/><circle cx="19" cy="18" r="2.2" fill="#a78bfa" stroke="none"/></svg></div>
			<div><h1>Fleet</h1><div class="tagline">GJC 노드 · 작업 관제</div></div>
		</div>
		<div class="live" id="live"><span class="dot"></span><span id="clock">연결 중</span></div>
	</header>
	<main>
		<section class="glass runtime rise" style="--i:1">
			<div class="eyebrow">Gajae Code Runtime · 허브</div>
			<div class="rt-row"><div class="rt-ver" id="rt-ver">—</div><div class="rt-age" id="rt-age"></div></div>
			<div class="chips">
				<span class="chip" id="rt-broker"><b></b><span>브로커</span></span>
				<span class="chip" id="rt-coord"><b></b><span>코디네이터</span></span>
				<span class="chip" id="rt-sess"><b></b><span>세션</span></span>
				<span class="chip" id="rt-cap"><b></b><span>배정</span></span>
			</div>
		</section>

		<div class="sec rise" style="--i:2"><h2>파이프라인</h2><span class="count" id="p-count"></span></div>
		<section class="glass pipe rise" style="--i:2">
			<div class="flow" id="flow"></div>
			<div class="outcome" id="outcome"></div>
			<p class="note">미검증 작업은 실행이 끝났지만 감독자 검증을 기다립니다. 검증 완료는 배포 완료를 의미하지 않습니다. 상태 불명은 실패가 확정된 상태가 아닙니다.</p>
		</section>
		<div class="list" id="tasks"><div class="skel"></div></div>

		<div class="sec rise" style="--i:3"><h2>노드 분배</h2><span class="count" id="n-count"></span></div>
		<div class="list nodes" id="nodes"><div class="skel"></div><div class="skel"></div></div>

		<div class="sec rise" style="--i:4"><h2>세션</h2><span class="count" id="s-count"></span></div>
		<div class="tabs" id="tabs"></div>
		<div class="list" id="sessions"><div class="skel"></div></div>
	</main>
	<footer class="rise" style="--i:5">노드 자원은 SSH 스트림으로 2초마다 · GJC 응답·세션은 30초마다 실측 · 작업 흐름은 Fleet DB 감사 기록</footer>
</div>
<script>
(function(){
	var $=function(id){return document.getElementById(id)};
	var esc=function(v){return String(v==null?'':v).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})};
	var sig={},open={},folds={},tab=null,lastCheck=0,fails=0,last=null,isLive=false,lastMsg=0,wsOk=false;
	var OS={darwin:'MAC',win32:'WIN',linux:'LNX'};
	var PHASE={queued:['warn','대기'],preparing:['info','준비 중'],dispatching:['info','전송 중'],active:['info','실행 중'],
		approval_required:['warn','승인 대기'],completed_unverified:['warn','실행 종료 · 감독자 검증 대기'],succeeded:['ok','검증 완료 · 배포 별도'],
		failed:['bad','실패'],blocked_unknown:['warn','상태 불명 · 실패 아님'],cancel_unknown:['warn','취소 상태 불명'],cancelled:['','취소됨']};
	var EXPORT_REVIEW=['warn','내보내기 불완전 · 운영자 수락 필요'];
	var RUN={preparing:1,dispatching:1,active:1},UNKNOWN={blocked_unknown:1,cancel_unknown:1};
	var SETTLE={failed_without_receipt:['bad','실패 · 실행 영수증 없음'],ended_without_receipt:['bad','종료 · 실행 영수증 없음 · 성공 아님']};
	function settleLabel(t){var s=SETTLE[t.settlement.kind]||['bad',t.settlement.kind];return t.lateReceipt?[s[0],s[1]+' · 늦은 영수증 '+t.lateReceipt.status]:s}
	var DISPO={deployed:'배포됨으로 기록 · 운영자 기록, Fleet 미검증',superseded:'후속 작업으로 대체 · 운영자 기록, 미검증 폐기','review-recorded':'검토 결과 기록 · 운영자 기록, Fleet 미검증',discarded:'폐기 · 운영자 기록, 미검증'};
<<<<<<< ours
	function unplaceable(t){return t.phase==='queued'&&!!t.placement&&t.placement.verdict==='unplaceable'}
	function phaseLabel(t){if(unplaceable(t))return ['bad','배정 불가 · 운영자 조치 필요'];if(t.phase==='archived'&&t.withdrawal)return ['mute','보관됨 · 운영자 철회 · 실행 안 됨'];if(t.phase==='archived')return t.disposition?['mute','보관됨 · '+(DISPO[t.disposition.kind]||'운영자 기록')]:['mute','보관됨'];if(t.settlement&&t.phase==='failed')return settleLabel(t);if(t.phase==='completed_unverified'&&!t.executionTerminal)return t.reason==='execution_failure_reported_end_unproven'?['warn','실패 보고됨 · 종료 미확인 · 실행 슬롯 유지']:['warn','종료 미확인 · 실행 슬롯 유지'];if(t.phase==='completed_unverified'&&t.deliverable)return ['warn',t.deliverable.label];return PHASE[t.phase]||['info',t.phase]}
=======
	function phaseLabel(t){if(t.phase==='archived')return t.disposition?['mute','보관됨 · '+(DISPO[t.disposition.kind]||'운영자 기록')]:['mute','보관됨'];if(t.settlement&&t.phase==='failed')return settleLabel(t);if(t.phase==='completed_unverified'&&!t.executionTerminal)return t.reason==='execution_failure_reported_end_unproven'?['warn','실패 보고됨 · 종료 미확인 · 실행 슬롯 유지']:['warn','종료 미확인 · 실행 슬롯 유지'];if(t.phase==='completed_unverified'&&t.exportReview==='required')return EXPORT_REVIEW;if(t.phase==='completed_unverified'&&t.deliverable)return ['warn',t.deliverable.label];return PHASE[t.phase]||['info',t.phase]}
>>>>>>> theirs
	function settleRows(t){if(!t.settlement)return '';var s=t.settlement,l=t.lateReceipt,h='<dt>원인</dt><dd>'+esc(s.cause)+'</dd>';
		if(l){h+='<dt>늦은 영수증</dt><dd>'+esc(l.status)+' · <span class="mono">'+esc(String(l.digest).slice(0,12))+'</span> · '+esc(l.observedAt)+' · 확정 결과 유지</dd>';
			if(l.acceptance)h+='<dt>영수증 승인</dt><dd>'+esc(l.acceptance.actor)+' · '+esc(l.acceptance.reason)+' · 검증기 대기</dd>';}
		else if(t.phase==='failed')h+='<dt>늦은 영수증 관측</dt><dd>'+esc(s.lateObservationUntil)+' 까지</dd>';
		return h}
	var KIND={submitted:'접수',selection:'노드 선택',reserved:'노드 배정',operation_intent:'실행 의도 기록',workspace_recorded:'작업공간 준비',
		session_recorded:'세션 생성',turn_recorded:'턴 시작',observation:'상태 관측',result_saved:'결과 회수',verification_receipt:'검증 실행',
<<<<<<< ours
		result_verified:'검증 완료',released:'배정 해제',unknown:'상태 불명',unknown_reconciled:'불명 해소',blocked:'차단',cancel_requested:'취소 요청',
		late_receipt_contradiction:'늦은 실행 영수증 · 확정 결과와 모순',late_receipt_conflict:'늦은 영수증 불일치',late_receipt_accepted:'늦은 영수증 승인 · 검증기 대기',node_health_warning:'불안정 노드 고정 배정 경고',withdrawn:'대기열에서 철회 (운영자)',
=======
		result_verified:'검증 완료',export_review_required:'내보내기 검토 필요',incomplete_export_accepted:'불완전 내보내기 운영자 수락',released:'배정 해제',unknown:'상태 불명',unknown_reconciled:'불명 해소',blocked:'차단',cancel_requested:'취소 요청',
		late_receipt_contradiction:'늦은 실행 영수증 · 확정 결과와 모순',late_receipt_conflict:'늦은 영수증 불일치',late_receipt_accepted:'늦은 영수증 승인 · 검증기 대기',node_health_warning:'불안정 노드 고정 배정 경고',
>>>>>>> theirs
		output_head_created:'커밋 생성 증명(리뷰 대상 가능)',output_head_unproven:'커밋 생성 미증명(리뷰 불가)'};
	var KEYKIND={submitted:1,reserved:1,workspace_recorded:1,session_recorded:1,turn_recorded:1,result_saved:1,result_verified:1};
	var STATE={working:['ok','작업 중'],waiting_answer:['warn','답변 대기'],waiting_permission:['warn','도구 권한 대기'],waiting_workflow:['warn','워크플로 입력 대기'],idle:['info','대기'],stale:['bad','응답 없음'],unknown:['','상태 확인 중'],ended:['','종료']};
	var STATE_ORDER={waiting_workflow:0,waiting_answer:0,waiting_permission:1,working:2,stale:3,unknown:4,idle:5,ended:6};
	var REASON={node_capacity:'슬롯 가득(이전 기록)',global_capacity:'전체 한도(이전 기록)',resources_unknown:'자원 측정 없음',resources_stale:'자원 측정 지연',cpu_busy:'CPU 바쁨',memory_low:'메모리 부족',disk_low:'디스크 부족',workspace_disk_unknown:'작업 디스크 미확인',disabled:'비활성',draining:'배출 중',unreachable:'연결 불가',sdk_not_ready:'SDK 미준비',model_not_ready:'모델 미준비',repo_unavailable:'이 저장소 미제공',manual_node_mismatch:'지정 노드 아님',os_mismatch:'OS 불일치',arch_mismatch:'아키텍처 불일치',model_unavailable:'모델 미제공',model_profile_unavailable:'모델 프로필 미제공',
		node_unstable:'노드 불안정',consecutive_observations:'안정 확인 관측 부족',decision_probe_required:'이번 결정의 실측 없음',no_history:'노드 건강 기록 없음'};
	var HEALTH_DIM={reachable:'Coordinator 도달',brokerSessionListOk:'Broker 세션 목록',resourceSampleOk:'자원 실측'};
	function reasonLabel(r){if(REASON[r])return REASON[r];if(HEALTH_DIM[r])return HEALTH_DIM[r]+' 실패 후 회복 중';if(String(r).indexOf('unobserved:')===0){var d=String(r).slice(11);return (HEALTH_DIM[d]||d)+' 미관측'}return r}
	var STAGES=['접수','배정','준비','세션','실행','결과','검증'];

	function hms(iso){var d=new Date(iso);return isNaN(d)?'':d.toTimeString().slice(0,8)}
	function dur(ms){if(!(ms>=0))return '';var s=Math.round(ms/1000);if(s<60)return s+'초';var m=Math.floor(s/60);if(m<60)return m+'분 '+(s%60)+'초';return Math.floor(m/60)+'시간 '+(m%60)+'분'}
	function ago(ms){if(!ms)return '';var s=Math.max(0,Math.round((Date.now()-ms)/1000));if(s<60)return s+'초 전';var m=Math.floor(s/60);if(m<60)return m+'분 전';var h=Math.floor(m/60);if(h<48)return h+'시간 전';return Math.floor(h/24)+'일 전'}
	function chipEl(id,cls,label){var el=$(id);el.className='chip '+cls;el.lastElementChild.textContent=label}
	var RELEASED_UNCONFIRMED='운영자 해제 · 세션 종료 미확인 (노드에서 실행 중일 수 있음)';
	function chip(cls,label,lead){return '<span class="chip '+cls+'">'+(lead||'<b></b>')+'<span>'+esc(label)+'</span></span>'}
	function put(id,key,html){var s=JSON.stringify(key);if(sig[id]===s)return false;var el=$(id);if(sig[id]!==undefined)el.classList.add('settled');sig[id]=s;el.innerHTML=html;return true}

	function flowHtml(p){
		return p.stages.map(function(s){
			var cls=s.inFlight>0?'st on':s.reached>0?'st seen':'st';
			return '<div class="'+cls+'"><div class="n">'+s.inFlight+'</div><div class="l">'+esc(s.label)+'</div><div class="r">누적 '+s.reached+'</div></div>';
		}).join('');
	}
	function outcomeHtml(d){
		var o=d.pipeline.outcome,s=d.summary;
		function c(cls,label,n){return '<span class="chip '+(n?cls:'mute')+'"><b></b><span>'+label+' '+n+'</span></span>'}
<<<<<<< ours
		return c('warn','대기',s.queuedTasks-(s.unplaceableTasks||0))+(s.unplaceableTasks>0?c('bad','배정 불가 · 운영자 조치',s.unplaceableTasks):'')+c('info','진행',s.activeTasks)+c('warn','승인 대기',o.approval)+c('ok',PHASE.succeeded[1],o.succeeded)+
			c('warn',PHASE.completed_unverified[1],o.unverified)+(o.unsettled>0?c('warn','정산 대기',o.unsettled):'')+(o.reportsCollected!=null?c('warn','보고서 회수됨 · 검증 아님',o.reportsCollected)+c('warn','운영자 분류 · 보고서 · 검증 아님',o.reportsClassified):'')+c('warn','실패 / 상태 불명',o.troubled)+c('','취소',o.cancelled);
=======
		return c('warn','대기',s.queuedTasks)+c('info','진행',s.activeTasks)+c('warn','승인 대기',o.approval)+c('ok',PHASE.succeeded[1],o.succeeded)+
			c('warn',PHASE.completed_unverified[1],o.unverified)+(o.unsettled>0?c('warn','정산 대기',o.unsettled):'')+(o.reportsCollected!=null?c('warn','보고서 회수됨 · 검증 아님',o.reportsCollected)+c('warn','운영자 분류 · 보고서 · 검증 아님',o.reportsClassified):'')+(o.exportIncomplete>0?c('warn',EXPORT_REVIEW[1],o.exportIncomplete):'')+c('warn','실패 / 상태 불명',o.troubled)+c('','취소',o.cancelled);
>>>>>>> theirs
	}
	function stepsHtml(t){
		var h='';
		for(var i=0;i<7;i++){
			var cls='';
			if(i<=t.stageIndex)cls=(RUN[t.phase]&&i===t.stageIndex)?'now':'done';
			else if(i===t.stageIndex+1&&t.phase==='failed')cls='fail';
			else if(i===t.stageIndex+1&&(UNKNOWN[t.phase]||t.phase==='completed_unverified'||t.phase==='approval_required'||t.phase==='queued'))cls='wait';
			h+='<i class="'+cls+'" style="--s:'+i+'"></i>';
		}
		return h;
	}
	function taskHtml(t,i){
		var p=phaseLabel(t),t0=t.submittedAt?Date.parse(t.submittedAt):0;
		var total=t0&&t.lastEventAt?dur(Date.parse(t.lastEventAt)-t0):'';
		var labels=STAGES.map(function(l,k){var at=t.stages[k];return '<span class="'+(at?'hit':'')+'">'+l+(at&&t0?'<br>+'+dur(Date.parse(at)-t0):'')+'</span>'}).join('');
		var sel=t.selection,alloc='';
		if(sel){
			alloc='<dt>선택</dt><dd>'+esc(sel.nodeId||'없음')+(sel.globalFull?' · 전체 한도 도달':'')+'</dd>';
			alloc+='<dt>제외</dt><dd>'+(sel.exclusions.length?sel.exclusions.map(function(x){return esc(x.nodeId)+' ('+x.reasons.map(function(r){return esc(reasonLabel(r))}).join(', ')+')'}).join(' · '):'없음')+'</dd>';
		}
		if(t.placement){var pl=t.placement,near=pl.blocking[0];
			alloc+='<dt>배정 판정</dt><dd>'+(pl.verdict==='unplaceable'?'배정 불가 · 운영자 설정 변경 전에는 배정되지 않음':'용량 대기 · 스스로 풀릴 수 있음')+(near?' · '+esc(near.nodeId)+' ('+(pl.verdict==='unplaceable'?near.structural:near.reasons).map(function(r){return esc(reasonLabel(r))}).join(', ')+')':'')+'</dd>';
			alloc+='<dt>판정 기록</dt><dd>거절 '+pl.rejections+'회 · '+esc(pl.since)+' 부터 · 최근 '+esc(pl.checkedAt)+'</dd><dt>운영자 문구</dt><dd>'+esc(pl.summary)+'</dd>';}
		var req=[];for(var k in t.required){var v=t.required[k];if(v!=null&&String(v)!=='')req.push(k+'='+(Array.isArray(v)?v.join(','):v))}
		alloc+='<dt>필수 조건</dt><dd>'+(req.length?esc(req.join(' · ')):'없음')+'</dd>';
		if(t.preferences.length)alloc+='<dt>선호</dt><dd>'+esc(t.preferences.join(' · '))+'</dd>';
		var ids='<dt>키</dt><dd>'+esc(t.key)+'</dd><dt>작업</dt><dd class="mono">'+esc(t.id)+'</dd><dt>요청자</dt><dd>'+esc(t.caller)+'</dd>'+
			(t.sessionId?'<dt>세션</dt><dd class="mono">'+esc(t.sessionId)+'</dd>':'')+(t.resourceReturn?'<dt>자원 반환</dt><dd>'+(t.resourceReturn.state==='returned'?'반환됨 · 최신 조회에서 세션 종료 확인':esc(RELEASED_UNCONFIRMED+' · 해제자 '+t.resourceReturn.operator+' · 사유 '+t.resourceReturn.reason))+'</dd>':'')+(t.turnId?'<dt>턴</dt><dd class="mono">'+esc(t.turnId)+'</dd>':'')+
			(t.resultStatus?'<dt>결과</dt><dd>'+(t.phase==='completed_unverified'?p[1]:t.verified?PHASE.succeeded[1]:t.settlement?esc(settleLabel(t)[1]):t.executionTerminal?esc(t.resultStatus)+' · 미검증':'마지막 관측 '+esc(t.resultStatus)+' · 종료 미확인')+'</dd>':'')+settleRows(t)+(t.reason?'<dt>사유</dt><dd>'+esc(t.reason)+'</dd>':'');
		if(t.withdrawal)ids+='<dt>철회</dt><dd>'+esc(t.withdrawal.actor)+' · '+esc(t.withdrawal.reason)+' · '+esc(t.withdrawal.at)+' · 노드에 보낸 것 없음</dd>';
		if(t.archivedFrom)ids+='<dt>보관 전 상태</dt><dd>'+esc(t.archivedFrom.phase)+'</dd><dt>원래 사유</dt><dd>'+esc(t.archivedFrom.reason||'없음')+'</dd>';
		if(t.disposition){var d=t.disposition;ids+='<dt>처분</dt><dd>'+esc(DISPO[d.kind]||d.kind)+'</dd>'+(d.commit?'<dt>커밋 (운영자 진술, 미검증)</dt><dd class="mono">'+esc(d.commit)+'</dd>':'')+(d.supersededBy?'<dt>대체한 작업</dt><dd class="mono">'+esc(d.supersededBy)+'</dd>':'')+(d.subject?'<dt>검토 대상</dt><dd>'+esc(d.subject)+'</dd><dt>판정 (운영자 기록)</dt><dd>'+(d.verdict==='clean'?'문제 없음':'문제 있음')+'</dd>':'')+'<dt>처분 사유</dt><dd>'+esc(d.reason)+'</dd><dt>처분자</dt><dd>'+esc(d.actor)+'</dd><dt>처분 시각</dt><dd>'+esc(d.at)+'</dd><dt>의미</dt><dd>운영자 기록 · Fleet 미검증 (전체 기록은 show)</dd>';}
		var tl=t.timeline.map(function(e){
			var cls=KEYKIND[e.kind]?'key':e.kind==='blocked'||e.kind==='late_receipt_contradiction'||e.kind==='late_receipt_conflict'?'bad':'';
			return '<li class="'+cls+'"><time>'+hms(e.at)+'</time><span>'+esc(KIND[e.kind]||e.kind)+(e.count>1?' ×'+e.count:'')+'</span>'+(e.detail?'<em>'+esc(e.detail)+'</em>':'')+'</li>';
		}).join('');
		return '<div class="glass tk rise'+(open[t.id]?' open':'')+'" data-id="'+esc(t.id)+'" style="--i:'+Math.min(i,8)+'">'+
			'<div class="tk-head"><div class="tk-key">'+esc(t.title||t.key)+'</div>'+chip(p[0],p[1],RUN[t.phase]?'<span class="spin"></span>':'')+'<span class="caret"></span></div>'+
			'<div class="tk-sub"><b>'+(t.nodeId?esc(t.nodeId):'미배정')+'</b>'+(t.held?' · 배정 유지':'')+(t.resourceReturn&&t.resourceReturn.state==='released_by_operator_unconfirmed'?' · '+RELEASED_UNCONFIRMED:'')+(t.submittedAt?' · '+hms(t.submittedAt)+' 접수':'')+(total?' · '+total:'')+'</div>'+
			'<div class="steps">'+stepsHtml(t)+'</div>'+
			'<div class="more"><div><div class="steplabels">'+labels+'</div>'+
			'<div class="blk"><h3>분배</h3><dl class="kv">'+alloc+'</dl></div>'+
			'<div class="blk"><h3>식별</h3><dl class="kv">'+ids+'</dl></div>'+
			'<div class="blk"><h3>기록 '+t.timeline.length+'</h3><ul class="tl">'+tl+'</ul></div></div></div></div>';
	}
	function fold(name,label,inner){
		return '<button class="fold'+(folds[name]?' open':'')+'" data-fold="'+name+'"><span>'+label+'</span><span class="caret"></span></button><div class="folded"><div>'+inner+'</div></div>';
	}
	/* An unplaceable queued task is not normally waiting work: it is listed with the tasks needing an operator check. */
	function isDone(t){return (t.phase==='queued'&&!!t.placement&&t.placement.verdict==='unplaceable')||(!(t.phase==='completed_unverified'&&!t.executionTerminal)&&!RUN[t.phase]&&t.phase!=='queued'&&t.phase!=='approval_required')}
	function tasksHtml(tasks,archived){
		if(!tasks.length&&!archived.length)return '<div class="empty">이 허브 DB에는 아직 접수된 작업이 없습니다</div>';
		var live=tasks.filter(function(t){return !isDone(t)}),done=tasks.filter(isDone);
		var h=live.length?live.map(taskHtml).join(''):'<div class="empty">진행 중인 작업이 없습니다</div>';
		if(done.length)h+=fold('tasks','결과 / 상태 확인 작업 '+done.length+'건',done.map(taskHtml).join(''));
		if(archived.length)h+=fold('archived','보관된 작업 '+archived.length+'건',archived.map(taskHtml).join(''));
		return h;
	}
	function probeChip(n){
		var p=n.probe;
		if(!p)return chip('','확인 중','<span class="spin"></span>');
		if(!p.probed)return p.resources&&p.resources.ok?chip('info','호스트 응답'):chip('','실측 안 함');
		if(!p.ok)return chip('bad','응답 없음');
		return chip('ok','응답 '+(p.elapsedMs!=null?(p.elapsedMs/1000).toFixed(1)+'s':''));
	}
	function gb(n){return n>=1099511627776?(n/1099511627776).toFixed(1)+'TB':(n/1073741824).toFixed(n>=10737418240?0:1)+'GB'}
	function meter(label,pct,text,m){
		var w=Math.max(0,Math.min(100,pct||0)),cls=w>=90?' hot':w>=75?' warn':'';
		return '<div class="res-row'+cls+'" data-m="'+m+'"><label>'+label+'</label><div class="bar"><u style="width:'+w.toFixed(1)+'%"></u></div><span>'+text+'</span></div>';
	}
	function resHtml(n){
		var r=n.resources;
		if(!r)return isLive?'<div class="res"><div class="skel" style="height:58px;border-radius:10px"></div></div>':'';
		if(!r.ok)return '<div class="meta" style="margin-bottom:10px"><b>자원</b> '+esc(r.error||'측정 실패')+'</div>';
		var cores=' <small>/ '+(r.physicalCores!=null?r.physicalCores+'코어 · ':'코어 미확인 · ')+(r.threads||r.cores)+'스레드</small>';
		var cpu=(r.cpuPct==null?'측정 중':Math.round(r.cpuPct)+'%')+(r.load1!=null?' <small>· 부하 '+r.load1.toFixed(2)+'</small>':'')+cores;
		var h=meter('CPU',r.cpuPct,cpu,'cpu');
		if(r.memTotal)h+=meter('메모리',r.memUsed/r.memTotal*100,gb(r.memUsed)+' <small>/ '+gb(r.memTotal)+(r.memReclaimed?' · 호스트 회수 '+gb(r.memReclaimed):'')+'</small>','mem');
		(r.disks||[]).forEach(function(d,i){h+=meter('디스크 <small>'+esc(d.path)+'</small>',d.used/d.total*100,gb(d.total-d.used)+' 남음 <small>/ '+gb(d.total)+'</small>','disk'+i)});
		return '<div class="res">'+h+'</div>';
	}
	/* Update a node's meters in place so bars slide to the new value instead of being rebuilt. */
	function applyRes(n){
		var all=document.querySelectorAll('#nodes [data-res]'),el=null;
		for(var i=0;i<all.length;i++)if(all[i].getAttribute('data-res')===n.id)el=all[i];
		if(!el)return;
		var html=resHtml(n);
		if(el.__html===html)return;
		el.__html=html;
		var tmp=document.createElement('div');tmp.innerHTML=html;
		var next=tmp.querySelectorAll('.res-row'),cur=el.querySelectorAll('.res-row');
		if(!next.length||next.length!==cur.length){el.innerHTML=html;return}
		for(var k=0;k<next.length;k++){
			cur[k].className=next[k].className;
			cur[k].querySelector('u').style.width=next[k].querySelector('u').style.width;
			cur[k].querySelector('span').innerHTML=next[k].querySelector('span').innerHTML;
			cur[k].querySelector('label').innerHTML=next[k].querySelector('label').innerHTML;
		}
	}
	function nodeHtml(n,i){
		var a=n.admission,adm;
		var idle=n.heldNotRunning>0?' · 미반환 <b>'+n.heldNotRunning+'</b>':'';
		if(!a)adm='<div class="adm"><i></i><span>자원 실측 꺼짐 · 배정 유지 <b>'+n.currentLoad+'</b>'+idle+'</span></div>';
		else adm='<div class="adm '+(a.open?'open':'hold')+'"><i></i><span>'+(a.open?'<b>신규 배정 가능</b>':'<b>신규 배정 보류</b> · '+esc(a.reasons.map(function(r){return reasonLabel(r)}).join(', ')))+' · 배정 유지 <b>'+n.currentLoad+'</b>'+idle+'</span></div>';
		var state=!n.enabled?'비활성':n.draining?'배출 중':'';
		var hold=n.holding.length?'<div class="hold">'+n.holding.map(function(t){var p=phaseLabel(t);return chip(p[0],t.key+' · '+p[1],RUN[t.phase]?'<span class="spin"></span>':'')}).join('')+'</div>':'';
		var unconfirmed=(n.possiblyRunning||[]).length?'<div class="hold">'+n.possiblyRunning.map(function(t){return chip('warn',t.key+' · '+RELEASED_UNCONFIRMED)}).join('')+'</div>':'';
		var ex=[];for(var r in n.exclusions)ex.push(esc(reasonLabel(r))+' ×'+n.exclusions[r]);
		var h=n.health,nh='';
		if(h)nh='<div class="adm nh '+(h.stable?'open':'hold')+'"><i></i><span>'+(h.stable?'<b>노드 안정</b>':'<b>노드 불안정</b> · '+esc(h.failingDimensions.map(reasonLabel).join(', ')))+' · 안정 관측 <b>'+h.consecutiveGood+'/'+h.required+'</b>'+
			(h.lastFailure?' · 최근 실패 '+esc(ago(h.lastFailure.at)):'')+' · '+(h.gating==='enforce'?'자동 배정에 적용':'관측 전용 · 자동 배정에 미적용')+
			((h.neverObservable||[]).length?' · <b>'+esc(h.neverObservable.map(function(d){return HEALTH_DIM[d]||d}).join(', '))+' 관측 불가</b> · 적용 시 자동 배정 영구 제외':'')+'</span></div>';
		var p=n.probe,meta='';
		if(p&&p.ok)meta+='<b>실측</b> '+esc(p.version||'')+(p.sessionsOk?' · 세션 '+p.liveSessions+' 활성 / '+p.totalSessions:p.sessionsError?' · 세션 조회 실패: '+esc(p.sessionsError):'')+'<br>';
		else if(p&&p.error)meta+='<b>GJC</b> '+esc(p.error)+'<br>';
		meta+='<b>등록값</b> SDK '+(n.sdkReady?'준비':'미준비')+' · 모델 '+(n.modelReady?'준비':'미준비')+(state?' · '+state:'')+
			(n.modelProfiles.length?'<br><b>프로필</b> '+esc(n.modelProfiles.join(', ')):'')+(ex.length?'<br><b>배정 제외</b> '+ex.join(' · '):'');
		return '<div class="glass nd rise" style="--i:'+i+'">'+
			'<div class="nd-top"><div class="os">'+esc(OS[n.os]||n.os)+'</div><div style="min-width:0"><div class="node-id">'+esc(n.id)+'</div><div class="node-sub">'+esc(n.os)+' · '+esc(n.arch)+'</div></div>'+probeChip(n)+'</div>'+
			adm+nh+hold+unconfirmed+'<div data-res="'+esc(n.id)+'">'+resHtml(n)+'</div>'+
			'<div class="stats"><div><b>'+n.assignedTotal+'</b><small>누적 배정</small></div><div><b>'+n.succeeded+'</b><small>'+PHASE.succeeded[1]+'</small></div><div><b>'+n.troubled+'</b><small>실패 / 상태 불명</small></div></div>'+
			'<div class="meta">'+meta+'</div></div>';
	}
	function sessHtml(n){
		var p=n.probe;
		if(!p)return '<div class="skel"></div>';
		if(!p.probed)return '<div class="empty">세션을 조회하지 않았습니다 — '+esc(p.error||'')+'</div>';
		if(!p.ok)return '<div class="empty">노드 응답 없음 — '+esc(p.error||'')+'</div>';
		if(!p.sessionsOk)return '<div class="empty">세션 조회 실패 — '+esc(p.sessionsError||'')+'</div>';
		if(!p.sessions.length)return '<div class="empty">세션이 없습니다</div>';
		function row(s,i){
			var title=s.taskTitle||s.taskKey||s.title,dir=String(s.cwd||'').split(/[\\\\/]/).filter(Boolean).slice(-2).join('/').replace(/([0-9a-f]{8})-[0-9a-f-]{27,}/g,'$1…');
			var st=STATE[s.state]||null;
			return '<div class="glass ss rise'+(s.live?' live':'')+(s.state?' st-'+esc(s.state):'')+'" style="--i:'+Math.min(i,8)+'"><span class="lamp"></span><div class="ss-main">'+
				'<div class="ss-title'+(title?'':' none')+'">'+esc(title||'아직 대화 없음')+'</div>'+
				'<div class="ss-sub">'+esc(dir||'(경로 없음)')+'</div></div>'+
				(s.live&&st?chip(st[0],st[1]+(s.pending>1?' '+s.pending:''),s.state==='working'?'<span class="spin"></span>':''):'')+
				(s.taskKey?chip('info','Fleet'):'')+'<span class="ss-age">'+ago(s.lastHeartbeatAt)+'</span></div>';
		}
		var live=p.sessions.filter(function(s){return s.live}).sort(function(a,b){return (STATE_ORDER[a.state]??9)-(STATE_ORDER[b.state]??9)}),ended=p.sessions.filter(function(s){return !s.live});
		var h=live.length?live.map(row).join(''):'<div class="empty">활성 세션이 없습니다</div>';
		var rest=p.totalSessions-p.liveSessions;
		if(ended.length)h+=fold('sess','종료된 세션 '+rest+'개'+(rest>ended.length?' · 최근 '+ended.length+'개만 표시':''),ended.map(row).join(''));
		return h;
	}

	function render(d){
		last=d;isLive=!!d.live;
		var g=d.gjcRuntime||{},s=d.summary;
		$('rt-ver').textContent=g.installed?(g.version||'설치됨'):(g.lastCheckedAt&&sig.rt?'미설치':'확인 중');sig.rt=1;
		lastCheck=g.installed&&g.lastCheckedAt?Date.parse(g.lastCheckedAt):0;
		if(g.brokerDiscovery==='ready')chipEl('rt-broker','ok','브로커 정상');
		else chipEl('rt-broker',g.brokerDiscovery?'warn':'','브로커 '+(g.brokerDiscovery||'확인 중'));
		if(g.mcpCoordinatorReady===true)chipEl('rt-coord','ok','코디네이터 준비');
		else chipEl('rt-coord',g.mcpCoordinatorReady===false?'bad':'',g.mcpCoordinatorReady===false?'코디네이터 미준비':'코디네이터 확인 중');
		if(typeof g.activeSessionsCount==='number')chipEl('rt-sess','info','세션 '+g.activeSessionsCount+' 활성 / '+g.totalSessionsCount);
		else chipEl('rt-sess','','세션 확인 중');
		chipEl('rt-cap',s.openNodes===0?'warn':'info','배정 유지 '+s.heldTasks+(s.openNodes!=null?' · 배정 가능 노드 '+s.openNodes+' / '+s.totalNodes:''));

		$('p-count').textContent='작업 '+s.totalTasks+'건';
		put('flow',d.pipeline,flowHtml(d.pipeline));
		$('flow').className='flow'+(s.activeTasks>0?' busy':'');
		put('outcome',[d.pipeline.outcome,s.queuedTasks,s.unplaceableTasks,s.activeTasks],outcomeHtml(d));
		put('tasks',[d.tasks,d.archivedTasks],tasksHtml(d.tasks,d.archivedTasks));

		$('n-count').textContent=s.totalNodes+'대';
		put('nodes',d.nodes.map(function(n){var c={};for(var k in n)c[k]=n[k];delete c.resources;c.probe=n.probe&&{o:n.probe.ok,p:n.probe.probed,v:n.probe.version,e:n.probe.error,l:n.probe.liveSessions,t:n.probe.totalSessions,se:n.probe.sessionsError,ms:Math.round((n.probe.elapsedMs||0)/200)};return c}),
			d.nodes.length?d.nodes.map(nodeHtml).join(''):'<div class="empty">등록된 노드가 없습니다</div>');
		d.nodes.forEach(applyRes);

		if(tab===null||!d.nodes.some(function(n){return n.id===tab}))tab=d.nodes.length?d.nodes[0].id:null;
		var liveAll=0,known=0;
		d.nodes.forEach(function(n){if(n.probe&&n.probe.sessionsOk){liveAll+=n.probe.liveSessions;known++}});
		$('s-count').textContent=known?'활성 '+liveAll+' · '+known+'/'+d.nodes.length+' 노드 조회':'';
		put('tabs',[tab,d.nodes.map(function(n){return [n.id,n.probe&&n.probe.liveSessions,n.probe&&n.probe.totalSessions]})],d.nodes.map(function(n){
			var p=n.probe,c=p&&p.sessionsOk?p.liveSessions+'/'+p.totalSessions:p?'–':'…';
			return '<button data-tab="'+esc(n.id)+'" class="'+(n.id===tab?'sel':'')+'">'+esc(n.id)+'<small>'+c+'</small></button>';
		}).join(''));
		var cur=d.nodes.filter(function(n){return n.id===tab})[0];
		put('sessions',cur?[tab,cur.probe&&cur.probe.checkedAt&&cur.probe.sessions,cur.probe&&[cur.probe.ok,cur.probe.error,cur.probe.sessionsError]]:null,cur?sessHtml(cur):'<div class="empty">노드가 없습니다</div>');
	}
	$('tasks').addEventListener('click',function(e){
		var el=e.target.closest('.tk');if(!el)return;
		var id=el.getAttribute('data-id');open[id]=!open[id];el.classList.toggle('open',!!open[id]);
	});
	document.querySelector('main').addEventListener('click',function(e){
		var b=e.target.closest('.fold');if(!b)return;e.stopPropagation();
		var name=b.getAttribute('data-fold');folds[name]=!folds[name];b.classList.toggle('open',!!folds[name]);
	});
	$('tabs').addEventListener('click',function(e){
		var b=e.target.closest('button');if(!b)return;tab=b.getAttribute('data-tab');if(last)render(last);
	});
	function tick(){
		if(!lastCheck){$('rt-age').textContent='';return}
		var sec=Math.max(0,Math.round((Date.now()-lastCheck)/1000));
		$('rt-age').textContent=sec<2?'방금 확인':sec+'초 전 확인';
	}
	function alive(){
		fails=0;lastMsg=Date.now();document.body.classList.remove('stale');$('live').classList.remove('down');
		$('clock').textContent=new Date().toTimeString().slice(0,8);
	}
	function down(){document.body.classList.add('stale');$('live').classList.add('down');$('clock').textContent='연결 끊김'}
	function poll(){
		fetch('/api/state',{cache:'no-store'}).then(function(r){if(!r.ok)throw new Error(r.status);return r.json()}).then(function(d){
			alive();render(d);
		}).catch(function(){if(++fails>=2)down()});
	}
	/* Live channel: full state every 2s plus each node's resource sample as it arrives. Polling is the fallback. */
	function connect(){
		var ws;
		try{ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws')}catch(e){setTimeout(connect,5000);return}
		ws.onopen=function(){wsOk=true};
		ws.onmessage=function(e){
			var m;try{m=JSON.parse(e.data)}catch(x){return}
			alive();
			if(m.type==='state')render(m.state);
			else if(m.type==='resources'&&last)for(var i=0;i<last.nodes.length;i++)if(last.nodes[i].id===m.nodeId){last.nodes[i].resources=m.resources;applyRes(last.nodes[i])}
		};
		ws.onclose=function(){wsOk=false;setTimeout(connect,2000)};
	}
	poll();connect();
	setInterval(function(){if(!wsOk)poll();else if(lastMsg&&Date.now()-lastMsg>8000)down()},3000);
	setInterval(tick,1000);
})();
</script>
</body>
</html>`;
