// アプリとしてインストールできるようにするための最小限の Service Worker。
// データは常にネットから取る（株価などが古いまま表示されないよう、キャッシュはしない）。
// 電波がないときだけ、その旨を表示する。
'use strict';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

const OFFLINE_HTML = `<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0"><title>オフライン</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
font-family:sans-serif;background:#f1f5f9;color:#0f172a;text-align:center;padding:16px}
button{margin-top:16px;padding:10px 20px;font-size:15px;border:0;border-radius:8px;background:#1d4ed8;color:#fff}</style>
</head><body><div><p>インターネットにつながっていません。</p>
<button onclick="location.reload()">再読み込み</button></div></body></html>`;

self.addEventListener('fetch', e => {
  if (e.request.mode !== 'navigate') return;   // 画面の読み込み以外はブラウザに任せる
  e.respondWith(
    fetch(e.request).catch(() =>
      new Response(OFFLINE_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })),
  );
});
