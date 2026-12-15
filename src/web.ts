/**
 * Browser chat UI served by the Worker at GET /.
 *
 * Self-contained: no external assets, no build step. Talks to the REST
 * mirror with an in-memory bearer, or an explicitly requested HttpOnly
 * browser session and an in-memory CSRF proof. Never put credentials in URLs.
 *
 * KakaoTalk-style features: emoji picker + big single-emoji "stickers"
 * (emoji only — real Kakao emoticons are copyrighted), clickable
 * hashtags with a tag panel, @mentions with autocomplete, reactions,
 * reply/quote, unread-count badges,
 * keyword search, a pinned notice bar, and date dividers.
 * Sync is polling (5s), incremental after the first load: each poll
 * asks /sync for messages newer than the cursor plus reaction/pin
 * state, and merges into the cached history (unread counts derive
 * from room status), so a long-lived room is not refetched whole.
 */

import { dashboardStyle, dashboardMarkup, dashboardScript } from "./dashboard.js";
import { VERSION } from "./version.js";

const CHAT_PAGE = `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>듀엣방</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #bacee0;
      --panel: #f7f8fa;
      --ink: #1f2933;
      --muted: #66727d;
      --mine: #fee500;
      --theirs: #ffffff;
      --line: rgba(31, 41, 51, 0.12);
      --danger: #b42318;
      --accent: #2f6fed;
    }
    * { box-sizing: border-box; }
    html, body { height: 100%; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Malgun Gothic", sans-serif;
      background: var(--bg);
      color: var(--ink);
    }
    .app {
      width: min(760px, 100%);
      height: 100vh;
      height: 100dvh;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      background: var(--bg);
      box-shadow: 0 0 24px rgba(31, 41, 51, 0.16);
    }
    header {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      gap: 8px;
      padding: calc(10px + env(safe-area-inset-top)) 14px 10px;
      background: rgba(247, 248, 250, 0.96);
      border-bottom: 1px solid var(--line);
    }
    header .titles { flex: 1; min-width: 0; }
    h1 { margin: 0; font-size: 19px; line-height: 1.25; }
    .app-version { color: var(--muted); font-size: 12px; font-weight: 600; vertical-align: 2px; }
    #js-error-banner {
      flex: 0 0 auto; display: flex; align-items: center; gap: 10px;
      margin: 12px 14px 0; padding: 11px 14px;
      border: 1px solid #f2b8b2; border-radius: 14px;
      background: #fff1f0; color: var(--danger);
      font-size: 13px; font-weight: 650; line-height: 1.5;
      overflow-wrap: anywhere;
    }
    #js-error-banner[hidden] { display: none; }
    #js-error-banner .js-error-text { flex: 1; min-width: 0; }
    #js-error-banner button {
      flex: 0 0 auto; padding: 6px 11px; font-size: 13px;
      background: #fff; color: var(--danger); border: 1px solid #f2b8b2;
    }
    .subtitle { margin-top: 2px; color: var(--muted); font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    button {
      border: 0;
      border-radius: 999px;
      padding: 9px 13px;
      font: inherit;
      font-size: 14px;
      font-weight: 650;
      cursor: pointer;
      background: none;
      color: inherit;
    }
    button:disabled { cursor: wait; opacity: 0.58; }
    .ghost { background: #e8edf2; color: var(--ink); }
    .ghost.active { background: #3b1e1e; color: #fff; }
    .primary { background: #3b1e1e; color: #fff; }
    .header-btn { padding: 8px 11px; font-size: 13px; white-space: nowrap; }

    #pinned-bar {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 14px;
      background: #fff8d6;
      border-bottom: 1px solid var(--line);
      font-size: 13px;
      cursor: pointer;
    }
    #pinned-bar[hidden] { display: none; }
    #pinned-bar .pin-label { font-weight: 800; flex: 0 0 auto; }
    #pinned-bar .pin-text { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    #pinned-bar .pin-unpin { flex: 0 0 auto; padding: 4px 9px; font-size: 12px; background: rgba(0,0,0,0.06); }

    #filter-bar {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 14px;
      background: #e8f0fe;
      border-bottom: 1px solid var(--line);
      font-size: 13px;
    }
    #filter-bar[hidden] { display: none; }
    #filter-bar .filter-text { flex: 1; font-weight: 650; }
    #filter-bar button { padding: 5px 11px; font-size: 13px; background: #fff; }

    #error-banner {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      gap: 10px;
      margin: 12px 14px 0;
      padding: 13px 15px;
      border: 1px solid #f2b8b2;
      border-radius: 14px;
      background: #fff1f0;
      color: var(--danger);
      font-size: 14px;
      font-weight: 650;
      line-height: 1.5;
      box-shadow: 0 2px 8px rgba(31, 41, 51, 0.10);
    }
    #error-banner[hidden] { display: none; }
    #error-banner .error-text { flex: 1; min-width: 0; }
    #error-banner button {
      flex: 0 0 auto; padding: 8px 13px; font-size: 13px;
      background: #fff; color: var(--danger);
      border: 1px solid #f2b8b2;
    }

    .tools-panel {
      flex: 0 0 auto;
      max-height: 46vh;
      max-height: 46dvh;
      overflow-y: auto;
      padding: 13px 16px 15px;
      background: var(--panel);
      border-bottom: 1px solid var(--line);
    }
    .tools-panel[hidden] { display: none; }
    .tools-panel h2 { margin: 0 0 4px; font-size: 16px; }
    .tools-panel .hint { margin: 0 0 11px; color: var(--muted); font-size: 13px; line-height: 1.5; }
    .search-row { display: flex; gap: 8px; }
    .search-row input {
      flex: 1; min-width: 0;
      border: 1px solid #cbd5df; border-radius: 12px;
      padding: 11px 13px; font: inherit; outline: none; background: #fff;
    }
    .search-row input:focus { border-color: #7b93a8; box-shadow: 0 0 0 3px rgba(123,147,168,0.18); }
    .tag-list { display: flex; flex-wrap: wrap; gap: 8px; }
    .tag-chip {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 7px 12px; border-radius: 999px;
      background: #fff; border: 1px solid var(--line);
      font-size: 14px; font-weight: 650; color: var(--accent);
    }
    .tag-chip .tag-count { color: var(--muted); font-size: 12px; font-weight: 600; }
    .tag-empty { color: var(--muted); font-size: 14px; }

    #messages {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      /* Scroll position is managed by renderMessages; browser scroll
         anchoring fighting the rebuild made the view jump upward. */
      overflow-anchor: none;
      padding: 16px 14px 22px;
    }
    .empty {
      max-width: 420px;
      margin: 12vh auto 0;
      padding: 18px;
      border-radius: 16px;
      background: rgba(255, 255, 255, 0.72);
      color: var(--muted);
      text-align: center;
      line-height: 1.55;
    }
    .date-divider {
      display: flex; justify-content: center; margin: 18px 0 14px;
    }
    .date-divider span {
      padding: 4px 13px; border-radius: 999px;
      background: rgba(31, 41, 51, 0.28); color: #fff;
      font-size: 12px; font-weight: 650;
    }
    .message-row { display: flex; margin: 0 0 13px; }
    .message-row.mine { justify-content: flex-end; }
    .message-wrap { max-width: min(78%, 560px); }
    .message-row.flash .bubble, .message-row.flash .sticker {
      outline: 3px solid rgba(47, 111, 237, 0.65);
      outline-offset: 2px;
    }
    .sender { margin: 0 4px 4px; color: #34424f; font-size: 13px; font-weight: 650; }
    .bubble-line { display: flex; align-items: flex-end; gap: 6px; }
    .mine .bubble-line { flex-direction: row-reverse; }
    .bubble {
      padding: 10px 13px;
      border-radius: 16px;
      background: var(--theirs);
      box-shadow: 0 1px 2px rgba(31, 41, 51, 0.08);
      line-height: 1.5;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      cursor: pointer;
    }
    .mine .bubble { background: var(--mine); border-top-right-radius: 5px; }
    .theirs .bubble { border-top-left-radius: 5px; }
    .sticker {
      font-size: 64px; line-height: 1.15; padding: 2px 4px;
      cursor: pointer; user-select: none;
    }
    .quote {
      margin-bottom: 7px; padding: 7px 10px;
      border-left: 3px solid rgba(31, 41, 51, 0.3);
      border-radius: 8px; background: rgba(31, 41, 51, 0.06);
      font-size: 13px; line-height: 1.45; cursor: pointer;
    }
    .quote .quote-author { font-weight: 750; }
    .quote .quote-body { color: #45545f; white-space: pre-wrap; overflow-wrap: anywhere; }
    .hashtag {
      padding: 0 1px; border-radius: 5px;
      color: var(--accent); font-weight: 700; font-size: inherit;
    }
    .hashtag:hover { background: rgba(47, 111, 237, 0.14); }
    .mention {
      padding: 0 3px; border-radius: 6px;
      background: rgba(47, 111, 237, 0.13);
      color: var(--accent); font-weight: 750;
    }
    .mention-me { background: rgba(254, 229, 0, 0.55); color: #6b5700; }
    .message-row.mentioned-me .bubble {
      background: #fff6cf;
      box-shadow: inset 3px 0 0 #f5c400, 0 1px 2px rgba(31, 41, 51, 0.08);
    }
    .message-row.mentioned-me .sticker {
      outline: 3px solid rgba(245, 196, 0, 0.75); outline-offset: 2px;
      border-radius: 16px;
    }

    #mention-popup {
      flex: 0 0 auto; padding: 6px;
      background: var(--panel); border-top: 1px solid var(--line);
      max-height: 240px; overflow-y: auto;
    }
    #mention-popup[hidden] { display: none; }
    #mention-popup .mention-hint {
      padding: 5px 10px 3px; color: var(--muted); font-size: 12px;
    }
    .mention-option {
      display: flex; align-items: center; gap: 8px; width: 100%;
      padding: 10px; border-radius: 12px; text-align: left;
      font-size: 15px;
    }
    .mention-option.active { background: #e8f0fe; }
    .mention-option .mention-at { font-weight: 800; color: var(--accent); }
    .mention-option .mention-who { color: var(--muted); font-size: 13px; }
    .mention-option .badge { margin-left: auto; }
    .meta {
      flex: 0 0 auto; display: flex; flex-direction: column;
      align-items: flex-start; gap: 1px;
    }
    .mine .meta { align-items: flex-end; }
    .unread-badge { color: #b8860b; font-size: 11px; font-weight: 800; line-height: 1.2; }
    .time { color: #52616d; font-size: 11px; line-height: 1.25; white-space: nowrap; }
    .more-btn { padding: 1px 5px; font-size: 13px; color: #52616d; line-height: 1; }

    .reactions { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 5px; }
    .mine .reactions { justify-content: flex-end; }
    .reaction-chip {
      display: inline-flex; align-items: center; gap: 4px;
      padding: 3px 9px; border-radius: 999px;
      background: rgba(255,255,255,0.92); border: 1px solid var(--line);
      font-size: 13px; line-height: 1.3;
    }
    .reaction-chip.mine-reaction { border-color: var(--accent); background: #e8f0fe; }
    .reaction-chip .reaction-count { font-weight: 750; font-size: 12px; }

    .actions {
      display: none; align-items: center; gap: 2px; margin-top: 6px;
      padding: 4px 6px; border-radius: 999px;
      background: rgba(255,255,255,0.95); box-shadow: 0 2px 8px rgba(31,41,51,0.16);
      width: fit-content;
    }
    .mine .actions { margin-left: auto; }
    .message-row.open .actions { display: flex; }
    @media (hover: hover) {
      .message-row:hover .actions { display: flex; }
    }
    .actions button { padding: 5px 8px; font-size: 16px; line-height: 1.2; }
    .actions button:hover { background: #eef2f6; }
    .actions .action-label { font-size: 13px; font-weight: 700; }
    .actions button.selected { background: #e8f0fe; outline: 1.5px solid var(--accent); }

    #status {
      min-height: 0; padding: 0 16px; color: var(--danger);
      background: rgba(247, 248, 250, 0.96); font-size: 13px; line-height: 1.45;
    }
    #status:not(:empty) { padding-top: 8px; }

    #reply-preview {
      flex: 0 0 auto; display: flex; align-items: center; gap: 10px;
      padding: 9px 14px; background: var(--panel);
      border-top: 1px solid var(--line); font-size: 13px;
    }
    #reply-preview[hidden] { display: none; }
    #reply-preview .reply-text { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #45545f; }
    #reply-preview .reply-text b { color: var(--ink); }
    #reply-cancel { padding: 4px 9px; background: #e8edf2; font-size: 13px; }

    #emoji-panel {
      flex: 0 0 auto; padding: 10px 12px 12px;
      background: var(--panel); border-top: 1px solid var(--line);
    }
    #emoji-panel[hidden] { display: none; }
    #emoji-panel .hint { margin: 0 2px 8px; color: var(--muted); font-size: 12px; }
    .emoji-grid {
      display: grid; grid-template-columns: repeat(auto-fill, minmax(42px, 1fr));
      gap: 2px; max-height: 196px; overflow-y: auto;
    }
    .emoji-grid button { padding: 7px 0; font-size: 25px; line-height: 1.25; border-radius: 12px; }
    .emoji-grid button:hover { background: #e8edf2; }

    /* Visually hidden, still announced by screen readers: the composer hint
       (#composer-hint) is referenced by aria-describedby, so it must stay in
       the accessibility tree without taking room in the composer row. */
    .sr-only {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      clip-path: inset(50%);
      white-space: nowrap;
      border: 0;
    }

    .composer {
      position: relative; z-index: 5;
      flex: 0 0 auto; display: flex; align-items: flex-end; gap: 8px;
      padding: 10px 12px calc(10px + env(safe-area-inset-bottom));
      background: rgba(247, 248, 250, 0.98); border-top: 1px solid var(--line);
    }
    #emoji-toggle { flex: 0 0 auto; min-height: 44px; padding: 8px 11px; font-size: 21px; background: #e8edf2; border-radius: 14px; }
    #emoji-toggle.active { background: #3b1e1e; }
    textarea {
      flex: 1 1 auto; min-width: 0; min-height: 44px; max-height: 132px; resize: none;
      border: 1px solid var(--line); border-radius: 14px;
      padding: 11px 13px; font: inherit; line-height: 1.4;
      outline: none; background: #fff;
    }
    textarea:focus { border-color: #7b93a8; box-shadow: 0 0 0 3px rgba(123, 147, 168, 0.18); }
    #send { flex: 0 0 auto; min-height: 44px; border-radius: 14px; white-space: nowrap; }

    #attach-toggle { flex: 0 0 auto; min-height: 44px; padding: 8px 11px; font-size: 20px; background: #e8edf2; border-radius: 14px; }
    #attach-tray {
      flex: 0 0 auto; display: flex; gap: 8px; flex-wrap: wrap;
      padding: 10px 12px; background: var(--panel);
      border-top: 1px solid var(--line);
    }
    #attach-tray[hidden] { display: none; }
    .attach-item {
      position: relative; display: flex; align-items: center; gap: 8px;
      max-width: 220px; padding: 6px 10px 6px 6px; border-radius: 12px;
      background: #fff; border: 1px solid var(--line); font-size: 13px;
    }
    .attach-item img { width: 40px; height: 40px; object-fit: cover; border-radius: 8px; }
    .attach-item .attach-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 650; }
    .attach-item .attach-size { color: var(--muted); font-size: 12px; }
    .attach-remove {
      flex: 0 0 auto; width: 24px; height: 24px; padding: 0;
      border-radius: 999px; background: #e8edf2; font-size: 14px; line-height: 1;
    }
    #drop-overlay {
      position: fixed; inset: 0; z-index: 30; display: grid;
      place-items: center; padding: 24px; pointer-events: none;
      background: rgba(47, 111, 237, 0.14);
    }
    #drop-overlay[hidden] { display: none; }
    #drop-overlay .drop-box {
      padding: 28px 36px; border: 3px dashed var(--accent);
      border-radius: 20px; background: rgba(255,255,255,0.94);
      color: var(--accent); font-size: 19px; font-weight: 800;
      text-align: center; line-height: 1.5;
    }
    .attachments { display: flex; flex-direction: column; gap: 6px; margin-top: 6px; }
    .attachments:empty { display: none; }
    .attachment-img {
      /* Reserve the box before the bytes load: an unsized img is ~0px
         tall at render time and grows to up to 320px on load, which
         pushed the scroll position up on every poll. JS replaces the
         placeholder aspect-ratio with the real one once known. */
      display: block; width: min(320px, 100%); height: auto;
      aspect-ratio: 4 / 3; object-fit: contain;
      border-radius: 12px; cursor: zoom-in; background: rgba(31,41,51,0.08);
    }
    .attachment-chip {
      display: flex; align-items: center; gap: 8px; width: fit-content;
      max-width: 100%; padding: 9px 12px; border-radius: 12px;
      background: rgba(31,41,51,0.06); font-size: 14px; text-align: left;
    }
    .attachment-chip .file-name { font-weight: 700; overflow-wrap: anywhere; }
    .attachment-chip .file-size { color: var(--muted); font-size: 12px; white-space: nowrap; }
    #image-overlay {
      position: fixed; inset: 0; z-index: 20; display: grid;
      place-items: center; padding: 18px; background: rgba(0,0,0,0.82);
      cursor: zoom-out;
    }
    #image-overlay[hidden] { display: none; }
    #image-overlay img { max-width: 100%; max-height: 100%; border-radius: 10px; }

    .login-backdrop {
      position: fixed; inset: 0; z-index: 10; display: grid;
      place-items: center; padding: 20px; background: rgba(31, 41, 51, 0.42);
    }
    .login-backdrop[hidden] { display: none; }
    .login-card {
      width: min(420px, 100%); padding: 26px; border-radius: 22px;
      background: #fff; box-shadow: 0 18px 50px rgba(0, 0, 0, 0.22);
    }
    .login-card h2 { margin: 0 0 8px; font-size: 23px; }
    .login-card p { margin: 0 0 18px; color: var(--muted); line-height: 1.6; }
    .login-card label { display: block; margin-bottom: 7px; font-weight: 650; }
    .login-card input {
      width: 100%; border: 1px solid #cbd5df; border-radius: 12px;
      padding: 12px 13px; font: inherit; outline: none;
    }
    .login-card { max-height: 90dvh; overflow-y: auto; }
    .login-card .remember { margin: 16px 0 6px; }
    .login-card .remember input { width: auto; }
    .login-card small { color: #52606e; line-height: 1.5; }
    .login-card input:focus { border-color: #7b93a8; box-shadow: 0 0 0 3px rgba(123, 147, 168, 0.18); }
    .login-error { min-height: 22px; margin: 9px 0 4px; color: var(--danger); font-size: 14px; line-height: 1.45; }
    .login-card button { width: 100%; min-height: 46px; margin-top: 8px; border-radius: 12px; }

    #admin-panel {
      flex: 0 0 auto; max-height: 52vh; max-height: 52dvh; overflow-y: auto;
      padding: 14px 16px 16px; background: var(--panel);
      border-bottom: 1px solid var(--line);
    }
    #admin-panel[hidden] { display: none; }
    #admin-panel h2 { margin: 0 0 4px; font-size: 16px; }
    #admin-panel .hint { margin: 0 0 12px; color: var(--muted); font-size: 13px; line-height: 1.5; }
    .participant-row { display: flex; align-items: center; gap: 8px; padding: 8px 0; border-top: 1px solid var(--line); }
    .participant-row .who { flex: 1; min-width: 0; }
    .participant-row .name { font-weight: 650; overflow-wrap: anywhere; }
    .participant-row .pid { color: var(--muted); font-size: 12px; }
    .badge { flex: 0 0 auto; padding: 2px 8px; border-radius: 999px; background: #e8edf2; color: #34424f; font-size: 12px; font-weight: 650; }
    .badge.agent { background: #e3e8ff; color: #2f3a8f; }
    .badge.admin { background: #fee500; color: #3b1e1e; }
    .danger-ghost { background: #fdecea; color: var(--danger); padding: 7px 11px; font-size: 13px; }
    .rename-ghost { background: #e8edf2; color: #34424f; padding: 7px 11px; font-size: 13px; }
    .participant-edit { padding: 10px 0 12px; border-top: 1px dashed var(--line); }
    .participant-edit label { display: block; margin: 8px 0 5px; font-size: 13px; font-weight: 650; }
    .participant-edit input {
      width: 100%; border: 1px solid #cbd5df; border-radius: 10px;
      padding: 10px 11px; font: inherit; background: #fff; outline: none;
    }
    .participant-edit .edit-actions { display: flex; gap: 8px; margin-top: 10px; }
    .participant-edit .edit-actions button { flex: 1; min-height: 40px; border-radius: 10px; }
    #naming .naming-row { margin-bottom: 14px; }
    #naming .naming-row .current { color: var(--muted); font-size: 13px; margin-bottom: 5px; }
    #naming .naming-actions { display: flex; gap: 8px; margin-top: 6px; }
    #naming .naming-actions button { flex: 1; }
    #naming .naming-never {
      width: 100%; margin-top: 8px; background: none; color: var(--muted);
      font-size: 13px; text-decoration: underline; min-height: 32px;
    }
    #invite-form { margin-top: 14px; padding-top: 14px; border-top: 1px solid var(--line); }
    #invite-form h3 { margin: 0 0 10px; font-size: 15px; }
    .invite-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 9px; }
    .invite-grid label { display: block; margin-bottom: 5px; font-size: 13px; font-weight: 650; }
    .invite-grid input, .invite-grid select {
      width: 100%; border: 1px solid #cbd5df; border-radius: 10px;
      padding: 10px 11px; font: inherit; background: #fff; outline: none;
    }
    #invite-submit { width: 100%; min-height: 44px; margin-top: 11px; border-radius: 12px; }
    #invite-result {
      margin-top: 13px; padding: 13px; border: 1px solid #f0d48a;
      border-radius: 14px; background: #fffaf0; line-height: 1.55;
    }
    #invite-result[hidden] { display: none; }
    #invite-result p { margin: 0 0 10px; font-size: 14px; }
    .secret-row { display: flex; gap: 8px; align-items: stretch; margin-top: 8px; }
    .secret-row code {
      flex: 1; min-width: 0; padding: 9px 10px; border-radius: 10px;
      background: #fff; border: 1px solid var(--line); font-size: 13px;
      overflow-wrap: anywhere; user-select: all;
    }
    .secret-label { margin-top: 10px; font-size: 13px; font-weight: 650; }
    #admin-error { min-height: 20px; margin-top: 9px; color: var(--danger); font-size: 14px; }
    @media (max-width: 560px) {
      .invite-grid { grid-template-columns: 1fr; }
      .message-wrap { max-width: 86%; }
      header { padding-left: 12px; padding-right: 12px; gap: 6px; }
      .header-btn { padding: 7px 9px; font-size: 12px; }
      .subtitle { display: none; }
    }
    ${dashboardStyle}
  </style>
</head>
<body>
  <main class="app">
    <header>
      <div class="titles">
        <h1>듀엣방 <span class="app-version">v${VERSION}</span></h1>
        <div class="subtitle">로비 · 주인님, helper, 척척이</div>
      </div>
      <button id="office-toggle" class="ghost header-btn" type="button" hidden>업무</button>
      <button id="search-toggle" class="ghost header-btn" type="button">검색</button>
      <button id="tags-toggle" class="ghost header-btn" type="button"># 태그</button>
      <button id="admin-toggle" class="ghost header-btn" type="button" hidden>참여자 관리</button>
      <button id="change-token" class="ghost header-btn" type="button">토큰 변경</button>
    </header>
    <div id="js-error-banner" hidden role="alert">
      <span class="js-error-text" id="js-error-text"></span>
      <button id="js-error-dismiss" type="button">닫기</button>
    </div>
    <div id="pinned-bar" hidden role="button" tabindex="0" aria-label="공지로 이동"></div>
    <div id="filter-bar" hidden>
      <span class="filter-text" id="filter-text"></span>
      <button id="filter-clear" type="button">전체 보기</button>
    </div>
    <section id="search-panel" class="tools-panel" hidden aria-label="메시지 검색">
      <h2>메시지 검색</h2>
      <p class="hint">키워드가 들어간 메시지만 모아 보여줘요.</p>
      <form id="search-form" class="search-row">
        <input id="search-input" type="search" placeholder="검색어 입력" autocomplete="off" aria-label="검색어">
        <button class="primary" type="submit">검색</button>
      </form>
    </section>
    <section id="tags-panel" class="tools-panel" hidden aria-label="해시태그 목록">
      <h2># 해시태그</h2>
      <p class="hint">메시지에 #태그를 붙이면 여기 모여요. 태그를 누르면 그 태그 메시지만 보여줘요.</p>
      <div id="tag-list" class="tag-list"></div>
    </section>
    <section id="admin-panel" hidden aria-label="참여자 관리">
      <h2>참여자 관리</h2>
      <p class="hint">사람 친구나 다른 AI 에이전트를 초대할 수 있어요. 초대 토큰은 만들 때 한 번만 보여요.</p>
      <div id="participant-list"></div>
      <form id="invite-form">
        <h3>새 참여자 초대</h3>
        <div class="invite-grid">
          <div>
            <label for="invite-name">이름</label>
            <input id="invite-name" type="text" maxlength="80" placeholder="예: 민수, 다른 에이전트" autocomplete="off">
          </div>
          <div>
            <label for="invite-kind">종류</label>
            <select id="invite-kind">
              <option value="human">사람</option>
              <option value="agent">AI 에이전트</option>
            </select>
          </div>
          <div>
            <label for="invite-id">아이디 (선택)</label>
            <input id="invite-id" type="text" maxlength="32" placeholder="비우면 자동으로 만들어요" autocomplete="off" spellcheck="false">
          </div>
        </div>
        <button id="invite-submit" class="primary" type="submit">초대 토큰 만들기</button>
        <div id="admin-error" role="alert"></div>
      </form>
      <div id="invite-result" hidden></div>
    </section>
    <div id="error-banner" hidden role="alert">
      <span class="error-text" id="error-text"></span>
      <button id="error-action" type="button">다시 시도</button>
    </div>
    <section id="messages" aria-live="polite" aria-label="대화 내용"></section>
    <div id="status" role="status"></div>
    <div id="reply-preview" hidden>
      <span class="reply-text" id="reply-text"></span>
      <button id="reply-cancel" type="button">취소</button>
    </div>
    <section id="emoji-panel" hidden aria-label="이모티콘 선택">
      <p class="hint">눌러서 입력창에 넣고, 더블클릭하면 스티커처럼 크게 바로 보내요.</p>
      <div id="emoji-grid" class="emoji-grid"></div>
    </section>
    <section id="mention-popup" hidden aria-label="멘션할 참여자 선택"></section>
    <section id="attach-tray" hidden aria-label="첨부할 파일"></section>
    <form id="composer" class="composer">
      <button id="attach-toggle" type="button" aria-label="파일 첨부" title="이미지·파일 첨부 (드래그나 붙여넣기도 돼요)">📎</button>
      <input id="file-input" type="file" multiple hidden
        accept="image/png,image/jpeg,image/gif,image/webp,.pdf,.txt,.md,.csv,.json,.zip,.mp3,.wav,.mp4,.docx,.xlsx,.pptx">
      <button id="emoji-toggle" type="button" aria-label="이모티콘 열기">😊</button>
      <textarea id="message-input" rows="1" maxlength="8000" enterkeyhint="enter"
        placeholder="메시지를 입력하세요 (Enter는 줄바꿈, 전송은 보내기 버튼) (@로 멘션, 파일은 📎·드래그·붙여넣기)"
        aria-label="메시지 입력" aria-describedby="composer-hint"></textarea>
      <span id="composer-hint" class="sr-only">Enter 키는 줄바꿈이고, 메시지 전송은 보내기 버튼으로만 됩니다.</span>
      <button id="send" class="primary" type="submit" aria-label="메시지 보내기">보내기</button>
    </form>
  </main>
  ${dashboardMarkup}
  <div id="image-overlay" hidden role="dialog" aria-label="이미지 크게 보기"><img id="image-overlay-img" alt="첨부 이미지"></div>
  <div id="drop-overlay" hidden aria-hidden="true"><div class="drop-box">📎 여기에 놓으면 첨부돼요</div></div>

  <div id="login" class="login-backdrop" hidden role="dialog" aria-modal="true" aria-label="듀엣방 입장">
    <form id="login-form" class="login-card">
      <h2>듀엣방 입장</h2>
      <p>사용자 토큰을 입력하세요. 기본 설정에서는 새로고침하면 로그아웃됩니다.</p>
      <label for="token-input">사용자 토큰</label>
      <input id="token-input" type="password" autocomplete="off" spellcheck="false" placeholder="토큰 붙여넣기">
      <label class="remember"><input id="remember" type="checkbox" autocomplete="off"> 이 기기에서 7일간 로그인 유지</label>
      <small>사람 계정 전용입니다. 기기를 사용하는 다른 사람도 내 계정으로 작업할 수 있으니 개인 기기에서만 선택하세요. 로그아웃하면 이 기기의 세션이 해제됩니다.</small>
      <div id="login-error" class="login-error" role="alert"></div>
      <button class="primary" type="submit">입장하기</button>
    </form>
  </div>

  <div id="naming" class="login-backdrop" hidden role="dialog" aria-modal="true" aria-label="에이전트 이름 설정">
    <form id="naming-form" class="login-card">
      <h2>에이전트 이름 정하기</h2>
      <p>아직 기본 이름인 에이전트가 있어요. 평소 부르는 이름으로 바꿔주세요. @멘션에도 바로 반영돼요.</p>
      <div id="naming-rows"></div>
      <div id="naming-error" class="login-error" role="alert"></div>
      <div class="naming-actions">
        <button id="naming-save" class="primary" type="submit">저장하기</button>
        <button id="naming-skip" class="ghost" type="button">건너뛰기</button>
      </div>
      <button id="naming-never" class="naming-never" type="button">다시 보지 않기</button>
    </form>
  </div>

  <script>
    // Installed before the main script so even an early/parse failure in
    // it surfaces on screen (mobile issues are otherwise undiagnosable).
    // Deliberately ES5-only.
    (function () {
      function showJsError(message) {
        try {
          var banner = document.getElementById("js-error-banner");
          var text = document.getElementById("js-error-text");
          if (!banner || !text) return;
          text.textContent = "오류: " + String(message || "알 수 없는 오류");
          banner.hidden = false;
        } catch (ignored) { /* never throw from the error handler */ }
      }
      window.__duetShowError = showJsError;
      window.addEventListener("error", function (event) {
        showJsError(event && event.message ? event.message : "스크립트 오류");
      });
      window.addEventListener("unhandledrejection", function (event) {
        var reason = event && event.reason;
        showJsError(reason && reason.message ? reason.message : String(reason || "처리되지 않은 오류"));
      });
      var dismiss = document.getElementById("js-error-dismiss");
      if (dismiss) {
        dismiss.addEventListener("click", function () {
          document.getElementById("js-error-banner").hidden = true;
        });
      }
    })();
  </script>
  <script>
    (function () {
      "use strict";
      var ROOM_ID = "lobby";
      var STORAGE_KEY = "duet-room-token";
      var POLL_MS = 5000;
      var REACTION_EMOJIS = ["❤️", "👍", "😂", "😮", "😢"];
      var EMOJIS = [
        "😀","😁","😂","🤣","😊","😍","😘","😎","🤩","🥳",
        "😴","🤔","🙄","😅","😭","😱","🥺","😤","🤯","🫠",
        "👍","👎","👏","🙌","🙏","💪","👌","✌️","🤝","👋",
        "❤️","🧡","💛","💚","💙","💜","🖤","💔","💯","🔥",
        "🎉","🎊","⭐","🌟","✨","💡","📌","✅","❌","⚠️",
        "☕","🍺","🍕","🍔","🍰","🎂","🌸","🌧️","☀️","🌙",
        "🐶","🐱","🐰","🦊","🐼","🚀","💻","📱","🎵","⚽"
      ];
      // Unicode property escapes as regex *literals* are a parse-time
      // SyntaxError on old WebKit (killing the whole script), so build
      // them via the RegExp constructor with a plain fallback.
      // NOTE: this page is a TS template literal — backslashes below are
      // doubled so the served page receives single backslashes. A single
      // backslash here once shipped a broken pictograph regex (a parse
      // error) that left every button dead.
      var PICTOGRAPH_PATTERN = null;
      try { PICTOGRAPH_PATTERN = new RegExp("\\\\p{Extended_Pictographic}", "u"); }
      catch (e) { PICTOGRAPH_PATTERN = null; }

      // localStorage can throw in some mobile browsers/webviews; never
      // let that kill the page (it left an empty room with no prompt).
      // Remove credentials persisted by older clients without reading them.
      try { localStorage.removeItem(STORAGE_KEY); } catch (error) {}
      function namingDismissed() {
        try { return localStorage.getItem(NAMING_DISMISSED_KEY) === "1"; }
        catch (error) { return false; }
      }
      function dismissNamingForever() {
        try { localStorage.setItem(NAMING_DISMISSED_KEY, "1"); }
        catch (error) { /* session-only dismissal still applies */ }
      }

      var token = "";
      var browserProof = "";
      function signedIn() { return !!(token || browserProof); }
      function authHeaders() {
        if (token) return { "authorization": "Bearer " + token };
        return browserProof ? { "x-office-csrf": browserProof } : {};
      }
      var me = null;
      var participants = []; // from room status; drives @mention UI
      var messages = []; // visible list (allMessages, filter applied)
      var allMessages = []; // full cached history, merged incrementally
      var syncCursor = 0; // newest message id merged into allMessages
      var cacheReady = false; // initial full load done for this token
      var pinnedMessage = null;
      var filter = null; // { type: "tag" | "search", value: string }
      var replyTo = null;
      var openActionsId = null;
      var pollTimer = null;
      var loading = false;
      var loadingSince = 0;
      var sending = false;

      function el(id) { return document.getElementById(id); }
      var messagesEl = el("messages"), statusEl = el("status");
      var errorBannerEl = el("error-banner"), errorTextEl = el("error-text");
      var errorActionEl = el("error-action");
      var loadErrorStatus = null;
      var composerEl = el("composer"), inputEl = el("message-input"), sendEl = el("send");
      var loginEl = el("login"), loginFormEl = el("login-form");
      var tokenInputEl = el("token-input"), loginErrorEl = el("login-error");
      var pinnedBarEl = el("pinned-bar");
      var filterBarEl = el("filter-bar"), filterTextEl = el("filter-text");
      var searchPanelEl = el("search-panel"), tagsPanelEl = el("tags-panel");
      var tagListEl = el("tag-list");
      var replyPreviewEl = el("reply-preview"), replyTextEl = el("reply-text");
      var emojiPanelEl = el("emoji-panel"), emojiGridEl = el("emoji-grid");
      var emojiToggleEl = el("emoji-toggle");
      var mentionPopupEl = el("mention-popup");
      var attachToggleEl = el("attach-toggle"), fileInputEl = el("file-input");
      var attachTrayEl = el("attach-tray");
      var imageOverlayEl = el("image-overlay"), imageOverlayImgEl = el("image-overlay-img");
      var pendingFiles = []; // [{ file, previewUrl }] not yet uploaded
      var fileUrlCache = {}; // attachment id -> object URL (survives polls)
      var imageSizeCache = {}; // attachment id -> {w,h} natural size
      var lastRenderSignature = null; // skip poll rebuilds when unchanged
      var adminToggleEl = el("admin-toggle"), adminPanelEl = el("admin-panel");
      var participantListEl = el("participant-list");
      var inviteFormEl = el("invite-form"), inviteNameEl = el("invite-name");
      var inviteKindEl = el("invite-kind"), inviteIdEl = el("invite-id");
      var inviteSubmitEl = el("invite-submit"), adminErrorEl = el("admin-error");
      var inviteResultEl = el("invite-result");
      var namingEl = el("naming"), namingFormEl = el("naming-form");
      var namingRowsEl = el("naming-rows"), namingErrorEl = el("naming-error");
      var namingShown = false; // popup at most once per page load
      var NAMING_DISMISSED_KEY = "duet-room-naming-dismissed";

      function showLogin(message) {
        loginErrorEl.textContent = message || "";
        loginEl.hidden = false;
        window.setTimeout(function () { tokenInputEl.focus(); }, 0);
      }
      function hideLogin() {
        loginEl.hidden = true;
        loginErrorEl.textContent = "";
        tokenInputEl.value = "";
      }

      // Message-loading failures must be visible in the chat area, never
      // a silently empty room. Polling keeps retrying; a successful load
      // clears the banner.
      function showLoadError(status) {
        loadErrorStatus = status || null;
        if (status === 401) {
          errorTextEl.textContent = "토큰이 맞지 않아요. 토큰 변경에서 다시 넣어주세요.";
          errorActionEl.textContent = "토큰 변경";
        } else {
          errorTextEl.textContent = "메시지를 불러오지 못했어요. 연결을 확인해 주세요.";
          errorActionEl.textContent = "다시 시도";
        }
        errorBannerEl.hidden = false;
      }
      function hideLoadError() {
        loadErrorStatus = null;
        errorBannerEl.hidden = true;
      }
      errorActionEl.addEventListener("click", function () {
        if (loadErrorStatus === 401) {
          showLogin("토큰이 맞지 않아요. 사용자 토큰을 다시 붙여넣어 주세요.");
        } else {
          enterRoom();
        }
      });

      async function api(path, options) {
        var requestOptions = options || {};
        var headers = Object.assign({}, requestOptions.headers || {}, authHeaders(), {
          "content-type": "application/json"
        });
        var controller = null;
        var timer = null;
        if (typeof AbortController !== "undefined") {
          controller = new AbortController();
          timer = window.setTimeout(function () { controller.abort(); }, 12000);
        }
        var response;
        try {
          response = await fetch(path, Object.assign({}, requestOptions, {
            headers: headers,
            redirect: "error",
            cache: "no-store",
            signal: controller ? controller.signal : undefined
          }));
        } catch (fetchError) {
          var networkError = new Error("연결이 지연되고 있어요. 다시 시도해 주세요.");
          networkError.status = 0;
          throw networkError;
        } finally {
          if (timer !== null) window.clearTimeout(timer);
        }
        var data = await response.json().catch(function () { return {}; });
        if (response.status === 401) {
          var authError = new Error("unauthorized");
          authError.status = 401;
          throw authError;
        }
        if (!response.ok) {
          var requestError = new Error(data.error || ("요청이 실패했어요. (" + response.status + ")"));
          requestError.status = response.status;
          requestError.code = data.code;
          throw requestError;
        }
        return data;
      }

      function handleAuthFailure() {
        // Drop the old DOM, private caches and any pending callbacks before
        // permitting a different identity to sign in.
        if (me) return window.location.reload();
        token = "";
        browserProof = "";
        me = null;
        updateAdminVisibility();
        hideLoadError();
        stopPolling();
        showLogin("토큰이 맞지 않아요. 사용자 토큰을 다시 붙여넣어 주세요.");
      }

      function parseDate(value) {
        if (!value) return null;
        var normalized = String(value).replace(" ", "T");
        if (!/[zZ]|[+-][0-9]{2}:?[0-9]{2}$/.test(normalized)) normalized += "Z";
        var date = new Date(normalized);
        return Number.isNaN(date.getTime()) ? null : date;
      }

      function formatTime(value) {
        var date = parseDate(value);
        if (!date) return String(value || "");
        return new Intl.DateTimeFormat("ko-KR", {
          hour: "numeric", minute: "2-digit"
        }).format(date);
      }

      function dateKey(date) {
        return date.getFullYear() + "-" + date.getMonth() + "-" + date.getDate();
      }

      function dateLabel(date) {
        var today = new Date();
        var yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
        if (dateKey(date) === dateKey(today)) return "오늘";
        if (dateKey(date) === dateKey(yesterday)) return "어제";
        return new Intl.DateTimeFormat("ko-KR", {
          year: "numeric", month: "long", day: "numeric", weekday: "short"
        }).format(date);
      }

      function isSingleEmoji(body) {
        var text = String(body || "").trim();
        if (!text) return false;
        var parts;
        if (typeof Intl !== "undefined" && Intl.Segmenter) {
          parts = Array.from(new Intl.Segmenter("ko", { granularity: "grapheme" }).segment(text));
          if (parts.length !== 1) return false;
        } else if (Array.from(text).length > 2) {
          return false;
        }
        return PICTOGRAPH_PATTERN ? PICTOGRAPH_PATTERN.test(text)
          : EMOJIS.indexOf(text) !== -1;
      }

      function isNearBottom() {
        return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 160;
      }
      function scrollToBottom() { messagesEl.scrollTop = messagesEl.scrollHeight; }

      // Whether the reader is pinned to the latest message. Updated by
      // real scrolling only: renderMessages rebuilds the list (which
      // clamps scrollTop and fires scroll events), so tracking is
      // suppressed while a rebuild settles.
      var stickToBottom = true;
      var suppressScrollTracking = false;
      messagesEl.addEventListener("scroll", function () {
        if (!suppressScrollTracking) stickToBottom = isNearBottom();
      }, { passive: true });

      function scrollToMessage(id) {
        var row = messagesEl.querySelector('[data-message-id="' + id + '"]');
        if (!row) return false;
        row.scrollIntoView({ behavior: "smooth", block: "center" });
        row.classList.add("flash");
        window.setTimeout(function () { row.classList.remove("flash"); }, 1600);
        return true;
      }

      // --- @mentions (mirrors src/mentions.ts) -------------------------
      // String scanning only, no regex literals: this page is a TS
      // template literal and backslash escapes here have bitten before.
      var MENTION_PARTICLES = [
        "께서", "에게", "한테", "이랑", "에서", "으로",
        "이", "가", "은", "는", "을", "를", "아", "야",
        "님", "도", "만", "의", "와", "과", "랑", "께", "로", "에"
      ];
      function isWordChar(ch) {
        if (!ch) return false;
        var code = ch.charCodeAt(0);
        if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) ||
            (code >= 97 && code <= 122) || ch === "_" || ch === "-") return true;
        if (code >= 0x3131 && code <= 0x318e) return true; // Hangul jamo
        if (code >= 0xac00 && code <= 0xd7a3) return true; // Hangul syllables
        return ch.toLowerCase() !== ch.toUpperCase();
      }
      function mentionEntries() {
        var entries = [];
        participants.forEach(function (participant) {
          var names = [participant.id, participant.displayName, participant.mentionName]
            .concat(participant.aliases || []);
          var seen = {};
          names.forEach(function (name) {
            if (name && !seen[name]) {
              seen[name] = true;
              entries.push({
                name: name, lower: name.toLowerCase(),
                participantId: participant.id
              });
            }
          });
        });
        entries.sort(function (a, b) { return b.name.length - a.name.length; });
        return entries;
      }
      function mentionTerminated(body, end) {
        if (end >= body.length) return true;
        if (!isWordChar(body[end])) return true;
        for (var k = 0; k < MENTION_PARTICLES.length; k++) {
          var particle = MENTION_PARTICLES[k];
          if (body.slice(end, end + particle.length) === particle) {
            var after = end + particle.length;
            if (after >= body.length || !isWordChar(body[after])) return true;
          }
        }
        return false;
      }
      // If a mention starts at body[i] === "@", return {end, participantId}.
      function mentionAt(body, i, entries) {
        if (i > 0) {
          var prev = body[i - 1];
          if (isWordChar(prev) || prev === "." || prev === "%" || prev === "+") {
            return null;
          }
        }
        var start = i + 1;
        var lowerBody = body.toLowerCase();
        for (var k = 0; k < entries.length; k++) {
          var entry = entries[k];
          var end = start + entry.name.length;
          if (lowerBody.slice(start, end) !== entry.lower) continue;
          if (!mentionTerminated(body, end)) continue;
          return { end: end, participantId: entry.participantId };
        }
        return null;
      }

      // Render message body with clickable #hashtag chips and highlighted
      // @mention chips (text nodes only, never innerHTML, so message text
      // cannot inject markup).
      function renderBody(container, body) {
        var entries = mentionEntries();
        var i = 0;
        var textStart = 0;
        function flushText(until) {
          if (until > textStart) {
            container.appendChild(document.createTextNode(body.slice(textStart, until)));
          }
        }
        while (i < body.length) {
          var ch = body[i];
          if (ch === "@") {
            var mention = mentionAt(body, i, entries);
            if (mention) {
              flushText(i);
              var chip = document.createElement("span");
              chip.className = "mention" +
                (me && mention.participantId === me.id ? " mention-me" : "");
              chip.textContent = body.slice(i, mention.end);
              container.appendChild(chip);
              i = mention.end;
              textStart = i;
              continue;
            }
          } else if (ch === "#" && (i === 0 || body.charCodeAt(i - 1) <= 32)) {
            var tagEnd = i + 1;
            while (tagEnd < body.length && isWordChar(body[tagEnd]) && body[tagEnd] !== "-") {
              tagEnd++;
            }
            if (tagEnd > i + 1) {
              flushText(i);
              var tagChip = document.createElement("button");
              tagChip.type = "button";
              tagChip.className = "hashtag";
              tagChip.textContent = body.slice(i, tagEnd);
              (function (tagText) {
                tagChip.addEventListener("click", function (event) {
                  event.stopPropagation();
                  setFilter({ type: "tag", value: tagText.replace(/^#+/, "") });
                });
              })(body.slice(i, tagEnd));
              container.appendChild(tagChip);
              i = tagEnd;
              textStart = i;
              continue;
            }
          }
          i++;
        }
        flushText(body.length);
        if (!container.childNodes.length) container.textContent = body;
      }

      function excerpt(body, max) {
        var text = String(body || "").replace(/\\s+/g, " ").trim();
        return text.length > max ? text.slice(0, max) + "…" : text;
      }
      function messageExcerpt(message, max) {
        if (message && String(message.body || "").trim()) {
          return excerpt(message.body, max);
        }
        var atts = (message && message.attachments) || [];
        if (atts.length) {
          return "📎 " + atts[0].name +
            (atts.length > 1 ? " 외 " + (atts.length - 1) + "개" : "");
        }
        return "";
      }

      function myReaction(message) {
        if (!me) return null;
        var found = null;
        (message.reactions || []).forEach(function (r) {
          if (r.participantIds.indexOf(me.id) !== -1) found = r.emoji;
        });
        return found;
      }

      async function toggleReaction(message, emoji) {
        var path = "/api/rooms/" + encodeURIComponent(ROOM_ID) +
          "/messages/" + message.id + "/reactions";
        try {
          if (myReaction(message) === emoji) {
            await api(path, { method: "DELETE" });
          } else {
            await api(path, { method: "POST", body: JSON.stringify({ emoji: emoji }) });
          }
          await refresh(false);
        } catch (error) {
          if (error && error.status === 401) handleAuthFailure();
          else statusEl.textContent = "반응을 남기지 못했어요. 다시 시도해 주세요.";
        }
      }

      async function togglePin(message) {
        try {
          if (message.pinned) {
            await api("/api/rooms/" + encodeURIComponent(ROOM_ID) + "/pin", { method: "DELETE" });
          } else {
            await api("/api/rooms/" + encodeURIComponent(ROOM_ID) + "/pin", {
              method: "POST",
              body: JSON.stringify({ message_id: message.id })
            });
          }
          await refresh(false);
        } catch (error) {
          if (error && error.status === 401) handleAuthFailure();
          else statusEl.textContent = "공지를 바꾸지 못했어요. 다시 시도해 주세요.";
        }
      }

      function setReplyTo(message) {
        replyTo = message;
        if (message) {
          replyTextEl.textContent = "";
          var who = document.createElement("b");
          who.textContent = message.authorName + "님에게 답장: ";
          replyTextEl.appendChild(who);
          replyTextEl.appendChild(document.createTextNode(messageExcerpt(message, 80)));
          replyPreviewEl.hidden = false;
          inputEl.focus();
        } else {
          replyPreviewEl.hidden = true;
        }
      }
      el("reply-cancel").addEventListener("click", function () { setReplyTo(null); });

      // --- attachments ---------------------------------------------------
      function formatSize(bytes) {
        if (bytes < 1024) return bytes + "B";
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + "KB";
        return (bytes / 1024 / 1024).toFixed(1) + "MB";
      }
      function isImageAttachment(att) {
        return String(att.contentType || "").indexOf("image/") === 0;
      }
      // Fetch bytes with the authenticated session (never a token in the
      // URL) and cache the object URL so 5s polls don't refetch.
      async function attachmentObjectUrl(att) {
        if (fileUrlCache[att.id]) return fileUrlCache[att.id];
        var response = await fetch("/api/files/" + encodeURIComponent(att.id), {
          headers: authHeaders(),
          cache: "no-store"
        });
        if (!response.ok) throw new Error("download failed " + response.status);
        var blob = await response.blob();
        var url = URL.createObjectURL(blob);
        fileUrlCache[att.id] = url;
        return url;
      }
      // Size the img box from the cached natural size (fit in 320x320,
      // never upscale) so the layout is identical before and after the
      // bytes load. Unknown sizes keep the CSS placeholder ratio.
      function applyImageSize(img, id) {
        var size = imageSizeCache[id];
        if (!size || !size.w || !size.h) return;
        var scale = Math.min(1, 320 / size.w, 320 / size.h);
        img.style.width = Math.round(size.w * scale) + "px";
        img.style.aspectRatio = size.w + " / " + size.h;
      }
      function buildAttachments(message) {
        var wrap = document.createElement("div");
        wrap.className = "attachments";
        (message.attachments || []).forEach(function (att) {
          if (isImageAttachment(att)) {
            var img = document.createElement("img");
            img.className = "attachment-img";
            img.alt = att.name;
            img.title = att.name + " (" + formatSize(att.size) + ")";
            applyImageSize(img, att.id);
            img.addEventListener("load", function () {
              if (img.naturalWidth && img.naturalHeight) {
                imageSizeCache[att.id] =
                  { w: img.naturalWidth, h: img.naturalHeight };
                applyImageSize(img, att.id);
              }
              // First load can still grow the list; stay pinned.
              if (stickToBottom) scrollToBottom();
            });
            if (fileUrlCache[att.id]) {
              // Cached: assign synchronously so the rebuild never
              // paints an empty, collapsed img.
              img.src = fileUrlCache[att.id];
            } else {
              attachmentObjectUrl(att).then(function (url) {
                img.src = url;
              }).catch(function () {
                img.alt = att.name + " (불러오지 못했어요)";
              });
            }
            img.addEventListener("click", function (event) {
              event.stopPropagation();
              attachmentObjectUrl(att).then(function (url) {
                imageOverlayImgEl.src = url;
                imageOverlayEl.hidden = false;
              }).catch(function () {
                statusEl.textContent = "이미지를 불러오지 못했어요.";
              });
            });
            wrap.appendChild(img);
          } else {
            var chip = document.createElement("button");
            chip.type = "button";
            chip.className = "attachment-chip";
            chip.title = "다운로드";
            var icon = document.createElement("span");
            icon.textContent = "📎";
            var name = document.createElement("span");
            name.className = "file-name";
            name.textContent = att.name;
            var size = document.createElement("span");
            size.className = "file-size";
            size.textContent = formatSize(att.size);
            chip.appendChild(icon);
            chip.appendChild(name);
            chip.appendChild(size);
            chip.addEventListener("click", function (event) {
              event.stopPropagation();
              attachmentObjectUrl(att).then(function (url) {
                var link = document.createElement("a");
                link.href = url;
                link.download = att.name;
                document.body.appendChild(link);
                link.click();
                link.remove();
              }).catch(function () {
                statusEl.textContent = "파일을 내려받지 못했어요.";
              });
            });
            wrap.appendChild(chip);
          }
        });
        return wrap;
      }
      imageOverlayEl.addEventListener("click", function () {
        imageOverlayEl.hidden = true;
        imageOverlayImgEl.removeAttribute("src");
      });

      function buildMessageRow(message) {
        var mine = !!me && message.authorId === me.id;
        var row = document.createElement("div");
        var mentionsMe = !!me && !mine &&
          (message.mentions || []).indexOf(me.id) !== -1;
        row.className = "message-row " + (mine ? "mine" : "theirs") +
          (openActionsId === message.id ? " open" : "") +
          (mentionsMe ? " mentioned-me" : "");
        row.dataset.messageId = String(message.id);

        var wrap = document.createElement("div");
        wrap.className = "message-wrap";

        if (!mine) {
          var sender = document.createElement("div");
          sender.className = "sender";
          sender.textContent = message.authorName || message.authorId || "알 수 없음";
          wrap.appendChild(sender);
        }

        var line = document.createElement("div");
        line.className = "bubble-line";

        var bubble;
        if (isSingleEmoji(message.body) && !message.replyToMessage &&
            !(message.attachments || []).length) {
          bubble = document.createElement("div");
          bubble.className = "sticker";
          bubble.textContent = String(message.body).trim();
          bubble.title = "스티커";
        } else {
          bubble = document.createElement("div");
          bubble.className = "bubble";
          if (message.replyToMessage) {
            var quote = document.createElement("div");
            quote.className = "quote";
            var quoteAuthor = document.createElement("div");
            quoteAuthor.className = "quote-author";
            quoteAuthor.textContent = message.replyToMessage.authorName;
            var quoteBody = document.createElement("div");
            quoteBody.className = "quote-body";
            quoteBody.textContent = excerpt(message.replyToMessage.body, 120) || "📎 첨부 파일";
            quote.appendChild(quoteAuthor);
            quote.appendChild(quoteBody);
            (function (targetId) {
              quote.addEventListener("click", function (event) {
                event.stopPropagation();
                if (!scrollToMessage(targetId) && filter) {
                  setFilter(null).then(function () { scrollToMessage(targetId); });
                }
              });
            })(message.replyToMessage.id);
            bubble.appendChild(quote);
          }
          if (String(message.body || "").trim()) {
            var bodyEl = document.createElement("span");
            renderBody(bodyEl, message.body || "");
            bubble.appendChild(bodyEl);
          }
          if ((message.attachments || []).length) {
            bubble.appendChild(buildAttachments(message));
          }
        }
        bubble.addEventListener("click", function () {
          openActionsId = openActionsId === message.id ? null : message.id;
          renderMessages(true);
        });

        var meta = document.createElement("div");
        meta.className = "meta";
        if (mine && message.unreadCount > 0) {
          var unread = document.createElement("span");
          unread.className = "unread-badge";
          unread.textContent = String(message.unreadCount);
          unread.title = "아직 안 읽은 사람 " + message.unreadCount + "명";
          meta.appendChild(unread);
        }
        var time = document.createElement("time");
        time.className = "time";
        time.textContent = formatTime(message.createdAt);
        if (message.createdAt) time.dateTime = String(message.createdAt);
        meta.appendChild(time);
        var more = document.createElement("button");
        more.type = "button";
        more.className = "more-btn";
        more.textContent = "⋯";
        more.title = "답장·반응·공지";
        more.addEventListener("click", function () {
          openActionsId = openActionsId === message.id ? null : message.id;
          renderMessages(true);
        });
        meta.appendChild(more);

        line.appendChild(bubble);
        line.appendChild(meta);
        wrap.appendChild(line);

        if (message.reactions && message.reactions.length) {
          var reactionsEl = document.createElement("div");
          reactionsEl.className = "reactions";
          message.reactions.forEach(function (reaction) {
            var chip = document.createElement("button");
            chip.type = "button";
            chip.className = "reaction-chip" +
              (me && reaction.participantIds.indexOf(me.id) !== -1 ? " mine-reaction" : "");
            chip.title = reaction.participantNames.join(", ");
            chip.appendChild(document.createTextNode(reaction.emoji + " "));
            var count = document.createElement("span");
            count.className = "reaction-count";
            count.textContent = String(reaction.count);
            chip.appendChild(count);
            chip.addEventListener("click", function () {
              toggleReaction(message, reaction.emoji);
            });
            reactionsEl.appendChild(chip);
          });
          wrap.appendChild(reactionsEl);
        }

        var actions = document.createElement("div");
        actions.className = "actions";
        var replyBtn = document.createElement("button");
        replyBtn.type = "button";
        replyBtn.className = "action-label";
        replyBtn.textContent = "답장";
        replyBtn.addEventListener("click", function () {
          openActionsId = null;
          setReplyTo(message);
          renderMessages(true);
        });
        actions.appendChild(replyBtn);
        REACTION_EMOJIS.forEach(function (emoji) {
          var btn = document.createElement("button");
          btn.type = "button";
          btn.textContent = emoji;
          btn.title = emoji + " 반응";
          if (myReaction(message) === emoji) btn.className = "selected";
          btn.addEventListener("click", function () { toggleReaction(message, emoji); });
          actions.appendChild(btn);
        });
        if (me && me.isAdmin) {
          var pinBtn = document.createElement("button");
          pinBtn.type = "button";
          pinBtn.className = "action-label";
          pinBtn.textContent = message.pinned ? "공지 해제" : "공지 고정";
          pinBtn.addEventListener("click", function () { togglePin(message); });
          actions.appendChild(pinBtn);
        }
        wrap.appendChild(actions);

        row.appendChild(wrap);
        return row;
      }

      function renderPinned() {
        pinnedBarEl.textContent = "";
        if (!pinnedMessage) {
          pinnedBarEl.hidden = true;
          return;
        }
        pinnedBarEl.hidden = false;
        var label = document.createElement("span");
        label.className = "pin-label";
        label.textContent = "📌 공지";
        var text = document.createElement("span");
        text.className = "pin-text";
        text.textContent = pinnedMessage.authorName + ": " + messageExcerpt(pinnedMessage, 90);
        pinnedBarEl.appendChild(label);
        pinnedBarEl.appendChild(text);
        if (me && me.isAdmin) {
          var unpin = document.createElement("button");
          unpin.type = "button";
          unpin.className = "pin-unpin";
          unpin.textContent = "해제";
          unpin.addEventListener("click", function (event) {
            event.stopPropagation();
            togglePin(pinnedMessage);
          });
          pinnedBarEl.appendChild(unpin);
        }
      }
      pinnedBarEl.addEventListener("click", function () {
        if (!pinnedMessage) return;
        if (!scrollToMessage(pinnedMessage.id) && filter) {
          var targetId = pinnedMessage.id;
          setFilter(null).then(function () { scrollToMessage(targetId); });
        }
      });

      function renderFilterBar() {
        if (!filter) {
          filterBarEl.hidden = true;
          return;
        }
        filterBarEl.hidden = false;
        filterTextEl.textContent = filter.type === "tag"
          ? "#" + filter.value + " · " + messages.length + "개"
          : '"' + filter.value + '" 검색 결과 · ' + messages.length + "개";
      }
      el("filter-clear").addEventListener("click", function () { setFilter(null); });

      function renderMessages(keepScroll) {
        var nearBottom = isNearBottom();
        var previousTop = messagesEl.scrollTop;
        suppressScrollTracking = true;
        messagesEl.textContent = "";
        if (!messages.length) {
          var empty = document.createElement("div");
          empty.className = "empty";
          empty.textContent = filter
            ? "조건에 맞는 메시지가 없어요."
            : "아직 메시지가 없어요. 첫 메시지를 남겨보세요.";
          messagesEl.appendChild(empty);
        } else {
          var lastDateKey = null;
          messages.forEach(function (message) {
            var date = parseDate(message.createdAt);
            if (date && dateKey(date) !== lastDateKey) {
              lastDateKey = dateKey(date);
              var divider = document.createElement("div");
              divider.className = "date-divider";
              var label = document.createElement("span");
              label.textContent = dateLabel(date);
              divider.appendChild(label);
              messagesEl.appendChild(divider);
            }
            messagesEl.appendChild(buildMessageRow(message));
          });
        }
        renderFilterBar();
        renderPinned();
        if (!keepScroll || nearBottom || stickToBottom) {
          stickToBottom = true;
          scrollToBottom();
          // Late layout (image decode, fonts) can grow the list after
          // this frame; re-pin for two frames so the reader actually
          // stays at the bottom instead of drifting up.
          window.requestAnimationFrame(function () {
            if (stickToBottom) scrollToBottom();
            window.requestAnimationFrame(function () {
              if (stickToBottom) scrollToBottom();
              suppressScrollTracking = false;
            });
          });
        } else {
          // Reading history: put the viewport back exactly where it was.
          messagesEl.scrollTop = previousTop;
          window.requestAnimationFrame(function () {
            suppressScrollTracking = false;
          });
        }
        // rAF never fires in a hidden tab; don't leave tracking off.
        window.setTimeout(function () { suppressScrollTracking = false; }, 600);
      }

      // Initial load only: the whole history, once. Polls after that
      // merge /sync deltas into allMessages (see refresh).
      async function fetchAllMessages() {
        var collected = [];
        var since = 0;
        for (;;) {
          var params = new URLSearchParams({ since: String(since), limit: "200" });
          var data = await api(
            "/api/rooms/" + encodeURIComponent(ROOM_ID) + "/messages?" + params.toString()
          );
          var batch = Array.isArray(data.messages) ? data.messages : [];
          collected = collected.concat(batch);
          if (batch.length < 200) break;
          since = data.nextCursor;
        }
        return collected;
      }

      // Hashtags in a body, mirroring the server parser (scan only,
      // no regex literals in this template literal).
      function extractHashtagsClient(body) {
        var tags = [];
        var text = String(body || "");
        var i = 0;
        while (i < text.length) {
          if (text[i] === "#" && (i === 0 || text.charCodeAt(i - 1) <= 32)) {
            var end = i + 1;
            while (end < text.length && isWordChar(text[end]) && text[end] !== "-") end++;
            if (end > i + 1) {
              var tag = text.slice(i + 1, end).toLowerCase();
              if (tags.indexOf(tag) === -1) tags.push(tag);
              i = end;
              continue;
            }
          }
          i++;
        }
        return tags;
      }

      // The visible list is the cached history with the tag/search
      // filter applied locally — no refetch when the filter changes.
      function visibleMessages() {
        if (!filter) return allMessages;
        if (filter.type === "tag") {
          var wanted = String(filter.value).toLowerCase();
          return allMessages.filter(function (m) {
            return extractHashtagsClient(m.body).indexOf(wanted) !== -1;
          });
        }
        var needle = String(filter.value).toLowerCase();
        return allMessages.filter(function (m) {
          return String(m.body || "").toLowerCase().indexOf(needle) !== -1;
        });
      }

      // Re-derive mutable per-message state after a merge: reactions
      // (from /sync), pinned flag, author names (renames), and unread
      // counts (from participants' read receipts in room status).
      function applyMutableState(reactionsById, pinnedId) {
        var nameById = {};
        participants.forEach(function (p) { nameById[p.id] = p.displayName; });
        allMessages.forEach(function (m) {
          if (reactionsById) m.reactions = reactionsById[String(m.id)] || [];
          m.pinned = pinnedId !== null && pinnedId !== undefined && m.id === pinnedId;
          if (nameById[m.authorId]) m.authorName = nameById[m.authorId];
          if (participants.length) {
            var unread = 0;
            participants.forEach(function (p) {
              if (p.id !== m.authorId && (p.lastReadMessageId || 0) < m.id) unread++;
            });
            m.unreadCount = unread;
          }
        });
      }

      function participantsSignature() {
        return participants.map(function (p) {
          return [p.id, p.displayName, p.mentionName,
            (p.aliases || []).join(","), p.lastReadMessageId || 0].join(":");
        }).join("|");
      }

      async function refresh(initial) {
        if (!signedIn()) return;
        if (loading && Date.now() - loadingSince < 20000) return;
        loading = true;
        loadingSince = Date.now();
        try {
          if (!me) {
            var meData = await api("/api/me");
            me = meData.participant || null;
            updateAdminVisibility();
          }
          var statusPromise = api(
            "/api/rooms/" + encodeURIComponent(ROOM_ID) + "/status"
          ).catch(function () { return null; });
          var reactionsById = null;
          var pinnedId = pinnedMessage ? pinnedMessage.id : null;
          var changed = false;

          if (initial || !cacheReady) {
            // First load for this token: whole history once, then
            // every poll below is a cursor delta.
            var full = await Promise.all([fetchAllMessages(), statusPromise]);
            allMessages = full[0];
            syncCursor = allMessages.length
              ? allMessages[allMessages.length - 1].id : 0;
            cacheReady = true;
            changed = true;
            if (full[1]) {
              pinnedMessage = full[1].pinnedMessage || null;
              pinnedId = pinnedMessage ? pinnedMessage.id : null;
              if (Array.isArray(full[1].participants)) {
                participants = full[1].participants;
              }
            }
          } else {
            // Incremental poll: only messages after the cursor, plus
            // reaction/pin state for the cached history.
            var known = {};
            allMessages.forEach(function (m) { known[m.id] = true; });
            for (;;) {
              var syncData = await api(
                "/api/rooms/" + encodeURIComponent(ROOM_ID) +
                "/sync?since=" + syncCursor + "&limit=200"
              );
              var batch = Array.isArray(syncData.messages) ? syncData.messages : [];
              batch.forEach(function (m) {
                if (!known[m.id]) { allMessages.push(m); known[m.id] = true; }
              });
              if (batch.length) changed = true;
              reactionsById = syncData.reactions || {};
              pinnedId = syncData.pinnedMessageId;
              syncCursor = syncData.nextCursor;
              if (!syncData.hasMore || !batch.length) break;
            }
            var statusData = await statusPromise;
            if (statusData) {
              pinnedMessage = statusData.pinnedMessage || null;
              if (Array.isArray(statusData.participants)) {
                participants = statusData.participants;
              }
            }
          }

          applyMutableState(reactionsById, pinnedId);
          messages = visibleMessages();
          statusEl.textContent = "";
          hideLoadError();
          // Cheap signature over mutable state only (cursor, reactions,
          // participants/read receipts, pin, filter) — unchanged polls
          // skip the rebuild so scroll position is never disturbed,
          // without stringifying the whole history every 5s.
          var signature = [
            syncCursor,
            reactionsById ? JSON.stringify(reactionsById) : "-",
            participantsSignature(),
            pinnedId === null || pinnedId === undefined ? "-" : pinnedId,
            filter ? filter.type + ":" + filter.value : "-",
            openActionsId === null ? "-" : openActionsId,
            me ? me.id + ":" + (me.isAdmin ? 1 : 0) : "",
            dateKey(new Date())
          ].join("|");
          if (initial || changed || signature !== lastRenderSignature) {
            lastRenderSignature = signature;
            renderMessages(!initial);
            if (initial) scrollToBottom();
          }
          maybeShowNaming();
          if (!tagsPanelEl.hidden) loadTags();
        } catch (error) {
          if (error && error.status === 401) return handleAuthFailure();
          showLoadError(error && error.status);
        } finally {
          loading = false;
        }
      }

      async function setFilter(nextFilter) {
        filter = nextFilter;
        openActionsId = null;
        if (cacheReady) {
          // Filter the cached history locally; no refetch.
          messages = visibleMessages();
          lastRenderSignature = null;
          renderMessages(false);
        } else {
          await refresh(true);
        }
      }

      function startPolling() {
        stopPolling();
        pollTimer = window.setInterval(function () { refresh(false); }, POLL_MS);
      }
      function stopPolling() {
        if (pollTimer !== null) window.clearInterval(pollTimer);
        pollTimer = null;
      }

      // --- search & tags -------------------------------------------------
      function togglePanel(panel, button) {
        var willOpen = panel.hidden;
        [searchPanelEl, tagsPanelEl, adminPanelEl].forEach(function (p) { p.hidden = true; });
        document.querySelectorAll("header .ghost").forEach(function (b) {
          b.classList.remove("active");
        });
        panel.hidden = !willOpen;
        if (willOpen && button) button.classList.add("active");
        return willOpen;
      }

      el("search-toggle").addEventListener("click", function () {
        if (togglePanel(searchPanelEl, this)) el("search-input").focus();
      });
      el("search-form").addEventListener("submit", function (event) {
        event.preventDefault();
        var keyword = el("search-input").value.trim();
        if (!keyword) return;
        searchPanelEl.hidden = true;
        setFilter({ type: "search", value: keyword });
      });

      async function loadTags() {
        try {
          var data = await api("/api/rooms/" + encodeURIComponent(ROOM_ID) + "/tags");
          var tags = Array.isArray(data.tags) ? data.tags : [];
          tagListEl.textContent = "";
          if (!tags.length) {
            var empty = document.createElement("span");
            empty.className = "tag-empty";
            empty.textContent = "아직 해시태그가 없어요. 메시지에 #태그를 붙여보세요.";
            tagListEl.appendChild(empty);
            return;
          }
          tags.forEach(function (entry) {
            var chip = document.createElement("button");
            chip.type = "button";
            chip.className = "tag-chip";
            chip.appendChild(document.createTextNode("#" + entry.tag));
            var count = document.createElement("span");
            count.className = "tag-count";
            count.textContent = entry.count + "개";
            chip.appendChild(count);
            chip.addEventListener("click", function () {
              tagsPanelEl.hidden = true;
              setFilter({ type: "tag", value: entry.tag });
            });
            tagListEl.appendChild(chip);
          });
        } catch (error) {
          if (error && error.status === 401) handleAuthFailure();
        }
      }
      el("tags-toggle").addEventListener("click", function () {
        if (togglePanel(tagsPanelEl, this)) loadTags();
      });

      // --- emoji picker --------------------------------------------------
      EMOJIS.forEach(function (emoji) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = emoji;
        btn.title = emoji;
        var clickTimer = null;
        btn.addEventListener("click", function () {
          if (clickTimer) return;
          clickTimer = window.setTimeout(function () {
            clickTimer = null;
            insertEmoji(emoji);
          }, 240);
        });
        btn.addEventListener("dblclick", function () {
          if (clickTimer) { window.clearTimeout(clickTimer); clickTimer = null; }
          sendText(emoji);
        });
        emojiGridEl.appendChild(btn);
      });

      function insertEmoji(emoji) {
        var start = inputEl.selectionStart || inputEl.value.length;
        var end = inputEl.selectionEnd || inputEl.value.length;
        inputEl.value = inputEl.value.slice(0, start) + emoji + inputEl.value.slice(end);
        var pos = start + emoji.length;
        inputEl.focus();
        inputEl.setSelectionRange(pos, pos);
        resizeInput();
      }

      emojiToggleEl.addEventListener("click", function () {
        emojiPanelEl.hidden = !emojiPanelEl.hidden;
        emojiToggleEl.classList.toggle("active", !emojiPanelEl.hidden);
        if (!emojiPanelEl.hidden) inputEl.focus();
      });

      // --- @mention autocomplete ---------------------------------------
      var mentionState = null; // { start, items, index }
      function hideMentionPopup() {
        mentionState = null;
        mentionPopupEl.hidden = true;
        mentionPopupEl.textContent = "";
      }
      function mentionQueryAtCursor() {
        var cursor = inputEl.selectionStart;
        if (cursor === null || cursor === undefined) return null;
        var before = inputEl.value.slice(0, cursor);
        var at = before.lastIndexOf("@");
        if (at < 0) return null;
        if (at > 0 && before.charCodeAt(at - 1) > 32) return null;
        var query = before.slice(at + 1);
        if (query.indexOf("@") !== -1) return null;
        for (var k = 0; k < query.length; k++) {
          if (query.charCodeAt(k) <= 32) return null;
        }
        return { start: at, query: query };
      }
      function mentionMatches(participant, query) {
        if (!query) return true;
        var needle = query.toLowerCase();
        var names = [participant.id, participant.displayName, participant.mentionName]
          .concat(participant.aliases || []);
        return names.some(function (name) {
          return name && name.toLowerCase().indexOf(needle) !== -1;
        });
      }
      function renderMentionPopup() {
        mentionPopupEl.textContent = "";
        if (!mentionState || !mentionState.items.length) {
          mentionPopupEl.hidden = true;
          return;
        }
        var hint = document.createElement("div");
        hint.className = "mention-hint";
        hint.textContent = "멘션할 참여자를 골라주세요";
        mentionPopupEl.appendChild(hint);
        mentionState.items.forEach(function (participant, index) {
          var option = document.createElement("button");
          option.type = "button";
          option.className = "mention-option" +
            (index === mentionState.index ? " active" : "");
          var at = document.createElement("span");
          at.className = "mention-at";
          at.textContent = "@" + (participant.mentionName || participant.id);
          var who = document.createElement("span");
          who.className = "mention-who";
          who.textContent = participant.displayName + " · " + participant.id;
          option.appendChild(at);
          option.appendChild(who);
          option.appendChild(badge(
            participant.kind === "agent" ? "AI 에이전트" : "사람",
            participant.kind === "agent" ? "agent" : ""
          ));
          // mousedown (not click) so the textarea keeps focus/selection.
          option.addEventListener("mousedown", function (event) {
            event.preventDefault();
            selectMention(index);
          });
          mentionPopupEl.appendChild(option);
        });
        mentionPopupEl.hidden = false;
      }
      function updateMentionPopup() {
        var found = mentionQueryAtCursor();
        if (!found || !participants.length) {
          hideMentionPopup();
          return;
        }
        var items = participants.filter(function (participant) {
          return (!me || participant.id !== me.id) &&
            mentionMatches(participant, found.query);
        });
        if (!items.length) {
          hideMentionPopup();
          return;
        }
        var keepIndex = mentionState && mentionState.start === found.start
          ? Math.min(mentionState.index, items.length - 1) : 0;
        mentionState = { start: found.start, items: items, index: keepIndex };
        renderMentionPopup();
      }
      function selectMention(index) {
        if (!mentionState) return;
        var participant = mentionState.items[index];
        if (!participant) return;
        var cursor = inputEl.selectionStart || inputEl.value.length;
        var insert = "@" + (participant.mentionName || participant.id) + " ";
        inputEl.value = inputEl.value.slice(0, mentionState.start) + insert +
          inputEl.value.slice(cursor);
        var pos = mentionState.start + insert.length;
        hideMentionPopup();
        inputEl.focus();
        inputEl.setSelectionRange(pos, pos);
        resizeInput();
      }

      // --- attaching files (button / drag-and-drop / paste) --------------
      var MAX_PENDING_FILES = 4;
      var MAX_FILE_BYTES = 10 * 1024 * 1024;
      var ALLOWED_EXTS = ["png","jpg","jpeg","gif","webp","pdf","txt","md",
        "csv","json","zip","mp3","wav","mp4","docx","xlsx","pptx"];
      function fileExt(name) {
        var dot = String(name || "").lastIndexOf(".");
        return dot > 0 ? String(name).slice(dot + 1).toLowerCase() : "";
      }
      function renderAttachTray() {
        attachTrayEl.textContent = "";
        attachTrayEl.hidden = !pendingFiles.length;
        pendingFiles.forEach(function (item, index) {
          var box = document.createElement("div");
          box.className = "attach-item";
          if (item.previewUrl) {
            var thumb = document.createElement("img");
            thumb.src = item.previewUrl;
            thumb.alt = item.file.name;
            box.appendChild(thumb);
          } else {
            var icon = document.createElement("span");
            icon.textContent = "📎";
            box.appendChild(icon);
          }
          var label = document.createElement("span");
          var nameEl = document.createElement("span");
          nameEl.className = "attach-name";
          nameEl.textContent = item.file.name;
          var sizeEl = document.createElement("span");
          sizeEl.className = "attach-size";
          sizeEl.textContent = " " + formatSize(item.file.size);
          label.appendChild(nameEl);
          label.appendChild(sizeEl);
          box.appendChild(label);
          var remove = document.createElement("button");
          remove.type = "button";
          remove.className = "attach-remove";
          remove.textContent = "✕";
          remove.title = "첨부 취소";
          remove.addEventListener("click", function () {
            if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
            pendingFiles.splice(index, 1);
            renderAttachTray();
          });
          box.appendChild(remove);
          attachTrayEl.appendChild(box);
        });
      }
      function addPendingFiles(fileList) {
        var files = Array.prototype.slice.call(fileList || []);
        for (var k = 0; k < files.length; k++) {
          var file = files[k];
          if (pendingFiles.length >= MAX_PENDING_FILES) {
            statusEl.textContent = "첨부는 한 번에 최대 4개까지예요.";
            break;
          }
          if (ALLOWED_EXTS.indexOf(fileExt(file.name)) === -1) {
            statusEl.textContent = "'" + file.name + "'은(는) 올릴 수 없는 형식이에요. 이미지·pdf·문서·zip 등만 돼요.";
            continue;
          }
          if (file.size > MAX_FILE_BYTES) {
            statusEl.textContent = "'" + file.name + "'이(가) 10MB를 넘어요.";
            continue;
          }
          pendingFiles.push({
            file: file,
            previewUrl: String(file.type || "").indexOf("image/") === 0
              ? URL.createObjectURL(file) : null
          });
        }
        renderAttachTray();
        if (pendingFiles.length) inputEl.focus();
      }
      attachToggleEl.addEventListener("click", function () {
        if (!signedIn()) { showLogin("먼저 사용자 토큰을 붙여넣어 주세요."); return; }
        fileInputEl.click();
      });
      fileInputEl.addEventListener("change", function () {
        addPendingFiles(fileInputEl.files);
        fileInputEl.value = "";
      });
      document.addEventListener("paste", function (event) {
        var data = event.clipboardData;
        var items = data && data.files;
        if (!items || !items.length) return;
        // A clipboard that also carries text (a spreadsheet or Word
        // selection) must still paste as multiline text; only a file-only
        // clipboard turns into an attachment.
        var text = data.getData ? data.getData("text/plain") : "";
        if (text) return;
        event.preventDefault();
        addPendingFiles(items);
      });
      // Document-level drag & drop: dropping a file anywhere on the page
      // must attach it, never navigate the browser to the file. (The .app
      // column is max 760px wide, so drops on the side margins used to
      // open the image in a new tab.)
      var dropOverlayEl = el("drop-overlay");
      var dragDepth = 0;
      function dragHasFiles(event) {
        var types = event.dataTransfer && event.dataTransfer.types;
        return !!types && Array.prototype.indexOf.call(types, "Files") !== -1;
      }
      function hideDropOverlay() {
        dragDepth = 0;
        dropOverlayEl.hidden = true;
      }
      document.addEventListener("dragenter", function (event) {
        if (!dragHasFiles(event)) return;
        event.preventDefault();
        dragDepth += 1;
        dropOverlayEl.hidden = false;
      });
      document.addEventListener("dragover", function (event) {
        if (!dragHasFiles(event)) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
        dropOverlayEl.hidden = false;
      });
      document.addEventListener("dragleave", function (event) {
        if (!dragHasFiles(event)) return;
        dragDepth = Math.max(0, dragDepth - 1);
        if (!dragDepth) dropOverlayEl.hidden = true;
      });
      document.addEventListener("drop", function (event) {
        if (!dragHasFiles(event)) return;
        event.preventDefault();
        hideDropOverlay();
        var files = event.dataTransfer && event.dataTransfer.files;
        if (files && files.length) addPendingFiles(files);
      });
      document.addEventListener("dragend", hideDropOverlay);

      async function uploadPendingFiles() {
        var ids = [];
        for (var k = 0; k < pendingFiles.length; k++) {
          statusEl.textContent = "파일 올리는 중… (" + (k + 1) + "/" +
            pendingFiles.length + ")";
          var form = new FormData();
          form.append("file", pendingFiles[k].file);
          var response = await fetch(
            "/api/rooms/" + encodeURIComponent(ROOM_ID) + "/files",
            {
              method: "POST",
              headers: authHeaders(),
              body: form,
              cache: "no-store"
            }
          );
          var data = await response.json().catch(function () { return {}; });
          if (response.status === 401) {
            var authError = new Error("unauthorized");
            authError.status = 401;
            throw authError;
          }
          if (!response.ok || !data.file) {
            throw new Error(data.error || "파일을 올리지 못했어요.");
          }
          ids.push(data.file.id);
        }
        return ids;
      }
      function clearPendingFiles() {
        pendingFiles.forEach(function (item) {
          if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        });
        pendingFiles = [];
        renderAttachTray();
      }

      // --- composer ------------------------------------------------------
      function resizeInput() {
        inputEl.style.height = "auto";
        inputEl.style.height = Math.min(inputEl.scrollHeight, 132) + "px";
      }
      inputEl.addEventListener("input", function () {
        resizeInput();
        updateMentionPopup();
      });
      inputEl.addEventListener("blur", function () {
        window.setTimeout(hideMentionPopup, 120);
      });
      // Issue #14: Enter only inserts a newline (desktop and mobile virtual
      // keyboards alike) and a message leaves the composer only through the
      // explicit Send button. The key that ends an IME composition belongs to
      // the IME, so a composing key must never be handled here.
      var composing = false;
      inputEl.addEventListener("compositionstart", function () { composing = true; });
      inputEl.addEventListener("compositionend", function () { composing = false; });
      function imeOwnsKey(event) {
        // keyCode 229 is the legacy "IME is processing" signal some mobile
        // keyboards still send when isComposing is not set.
        return !!event.isComposing || composing || event.keyCode === 229;
      }
      inputEl.addEventListener("keydown", function (event) {
        if (imeOwnsKey(event)) return;
        if (mentionState) {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            var delta = event.key === "ArrowDown" ? 1 : -1;
            var count = mentionState.items.length;
            mentionState.index = (mentionState.index + delta + count) % count;
            renderMentionPopup();
            return;
          }
          if (event.key === "Enter" || event.key === "Tab") {
            event.preventDefault();
            selectMention(mentionState.index);
            return;
          }
          if (event.key === "Escape") {
            event.preventDefault();
            hideMentionPopup();
            return;
          }
        }
        // No Enter branch here: Enter keeps the textarea's default so it
        // inserts a newline (Shift+Enter too). Sending is the Send button.
      });

      async function sendText(text, attachmentIds) {
        if ((!text && !(attachmentIds || []).length) || sending) return false;
        if (!signedIn()) {
          showLogin("먼저 사용자 토큰을 붙여넣어 주세요.");
          return false;
        }
        sending = true;
        sendEl.disabled = true;
        statusEl.textContent = "";
        try {
          var body = { text: text };
          if (replyTo) body.reply_to = replyTo.id;
          if (attachmentIds && attachmentIds.length) {
            body.attachment_ids = attachmentIds;
          }
          await api("/api/rooms/" + encodeURIComponent(ROOM_ID) + "/messages", {
            method: "POST",
            body: JSON.stringify(body)
          });
          setReplyTo(null);
          if (filter) filter = null;
          stickToBottom = true;
          await refresh(false);
          return true;
        } catch (error) {
          if (error && error.status === 401) handleAuthFailure();
          else statusEl.textContent = "메시지를 보내지 못했어요. 연결을 확인하고 다시 시도해 주세요.";
          return false;
        } finally {
          sending = false;
          sendEl.disabled = false;
        }
      }

      composerEl.addEventListener("submit", async function (event) {
        event.preventDefault();
        var text = inputEl.value.trim();
        if (!text && !pendingFiles.length) return;
        if (sending) return;
        var attachmentIds = [];
        if (pendingFiles.length) {
          sending = true;
          sendEl.disabled = true;
          try {
            attachmentIds = await uploadPendingFiles();
          } catch (error) {
            sending = false;
            sendEl.disabled = false;
            if (error && error.status === 401) handleAuthFailure();
            else statusEl.textContent = error.message || "파일을 올리지 못했어요.";
            return;
          }
          sending = false;
          sendEl.disabled = false;
        }
        if (await sendText(text, attachmentIds)) {
          inputEl.value = "";
          clearPendingFiles();
          hideMentionPopup();
          resizeInput();
        }
        inputEl.focus();
      });

      // --- agent naming popup -------------------------------------------
      // Shown once per load to an admin when an agent still carries a
      // generic default name (server flags needsNaming; custom names
      // like helper/척척이 never trigger it). A name parsed from the
      // agent's MCP clientInfo arrives as suggestedName and prefills
      // the input — saving is always the admin's decision.
      function maybeShowNaming() {
        if (namingShown || !me || !me.isAdmin) return;
        if (!namingEl.hidden || !loginEl.hidden) return;
        if (namingDismissed()) return;
        var targets = participants.filter(function (participant) {
          return participant.needsNaming;
        });
        if (!targets.length) return;
        namingShown = true;
        namingRowsEl.textContent = "";
        namingErrorEl.textContent = "";
        targets.forEach(function (participant) {
          var row = document.createElement("div");
          row.className = "naming-row";
          var current = document.createElement("div");
          current.className = "current";
          current.textContent = "지금 이름: " + participant.displayName +
            " (" + participant.id + ")" +
            (participant.suggestedName
              ? " · 에이전트가 알려준 이름: " + participant.suggestedName
              : "");
          var label = document.createElement("label");
          label.textContent = "새 이름";
          label.htmlFor = "naming-input-" + participant.id;
          var input = document.createElement("input");
          input.id = "naming-input-" + participant.id;
          input.type = "text";
          input.maxLength = 80;
          input.autocomplete = "off";
          input.placeholder = "예: helper, 척척이";
          input.value = participant.suggestedName || "";
          input.setAttribute("data-participant-id", participant.id);
          row.appendChild(current);
          row.appendChild(label);
          row.appendChild(input);
          namingRowsEl.appendChild(row);
        });
        namingEl.hidden = false;
        var first = namingRowsEl.querySelector("input");
        if (first) window.setTimeout(function () { first.focus(); }, 0);
      }

      namingFormEl.addEventListener("submit", async function (event) {
        event.preventDefault();
        var inputs = namingRowsEl.querySelectorAll("input[data-participant-id]");
        var saveBtn = el("naming-save");
        saveBtn.disabled = true;
        namingErrorEl.textContent = "";
        try {
          for (var i = 0; i < inputs.length; i++) {
            var name = inputs[i].value.trim();
            if (!name) continue;
            await api(
              "/api/participants/" +
                encodeURIComponent(inputs[i].getAttribute("data-participant-id")),
              { method: "PATCH", body: JSON.stringify({ display_name: name }) }
            );
          }
          namingEl.hidden = true;
          await refresh(true);
        } catch (error) {
          if (error && error.status === 401) {
            namingEl.hidden = true;
            handleAuthFailure();
          } else {
            namingErrorEl.textContent = "저장하지 못했어요. 다시 시도해 주세요.";
          }
        } finally {
          saveBtn.disabled = false;
        }
      });
      el("naming-skip").addEventListener("click", function () {
        namingEl.hidden = true; // this load only; next visit asks again
      });
      el("naming-never").addEventListener("click", function () {
        dismissNamingForever();
        namingEl.hidden = true;
      });

      ${dashboardScript}

      // --- admin: participant management ---------------------------------
      function updateAdminVisibility() {
        var isAdmin = !!me && !!me.isAdmin;
        el("office-toggle").hidden = !me;
        adminToggleEl.hidden = !isAdmin;
        if (!isAdmin) adminPanelEl.hidden = true;
      }

      function badge(text, className) {
        var span = document.createElement("span");
        span.className = "badge" + (className ? " " + className : "");
        span.textContent = text;
        return span;
      }

      function renderParticipants(participants) {
        participantListEl.textContent = "";
        participants.forEach(function (participant) {
          var row = document.createElement("div");
          row.className = "participant-row";
          var who = document.createElement("div");
          who.className = "who";
          var name = document.createElement("div");
          name.className = "name";
          name.textContent = participant.displayName;
          var pid = document.createElement("div");
          pid.className = "pid";
          pid.textContent = participant.id;
          who.appendChild(name);
          who.appendChild(pid);
          row.appendChild(who);
          row.appendChild(badge(
            participant.kind === "agent" ? "AI 에이전트" : "사람",
            participant.kind === "agent" ? "agent" : ""
          ));
          if (participant.isAdmin) row.appendChild(badge("관리자", "admin"));
          var rename = document.createElement("button");
          rename.type = "button";
          rename.className = "rename-ghost";
          rename.textContent = "이름 수정";
          rename.addEventListener("click", function () {
            toggleRenameForm(participant, row);
          });
          row.appendChild(rename);
          if (!participant.isAdmin && (!me || participant.id !== me.id)) {
            var remove = document.createElement("button");
            remove.type = "button";
            remove.className = "danger-ghost";
            remove.textContent = "내보내기";
            remove.addEventListener("click", function () {
              removeParticipant(participant, remove);
            });
            row.appendChild(remove);
          }
          participantListEl.appendChild(row);
        });
      }

      function toggleRenameForm(participant, row) {
        var existing = row.nextSibling;
        if (existing && existing.className === "participant-edit") {
          existing.remove();
          return;
        }
        var form = document.createElement("form");
        form.className = "participant-edit";
        var nameLabel = document.createElement("label");
        nameLabel.textContent = "이름";
        var nameInput = document.createElement("input");
        nameInput.type = "text";
        nameInput.maxLength = 80;
        nameInput.autocomplete = "off";
        nameInput.value = participant.displayName;
        var aliasLabel = document.createElement("label");
        aliasLabel.textContent = "@멘션 별칭 (쉼표로 구분)";
        var aliasInput = document.createElement("input");
        aliasInput.type = "text";
        aliasInput.autocomplete = "off";
        aliasInput.placeholder = "예: helper, 듀엣";
        aliasInput.value = (participant.aliases || []).join(", ");
        var actions = document.createElement("div");
        actions.className = "edit-actions";
        var save = document.createElement("button");
        save.type = "submit";
        save.className = "primary";
        save.textContent = "저장";
        var cancel = document.createElement("button");
        cancel.type = "button";
        cancel.className = "ghost";
        cancel.textContent = "취소";
        cancel.addEventListener("click", function () { form.remove(); });
        actions.appendChild(save);
        actions.appendChild(cancel);
        form.appendChild(nameLabel);
        form.appendChild(nameInput);
        form.appendChild(aliasLabel);
        form.appendChild(aliasInput);
        form.appendChild(actions);
        form.addEventListener("submit", async function (event) {
          event.preventDefault();
          var name = nameInput.value.trim();
          if (!name) { nameInput.focus(); return; }
          var aliases = aliasInput.value.split(",")
            .map(function (a) { return a.trim(); })
            .filter(function (a) { return a.length > 0; });
          save.disabled = true;
          adminErrorEl.textContent = "";
          try {
            await api("/api/participants/" + encodeURIComponent(participant.id), {
              method: "PATCH",
              body: JSON.stringify({ display_name: name, aliases: aliases })
            });
            await loadParticipants();
            await refresh(true);
          } catch (error) {
            if (error && error.status === 401) handleAuthFailure();
            else {
              adminErrorEl.textContent = "이름을 바꾸지 못했어요. 별칭은 공백 없이 입력해 주세요.";
              save.disabled = false;
            }
          }
        });
        row.after(form);
        nameInput.focus();
      }

      async function loadParticipants() {
        var data = await api("/api/participants");
        renderParticipants(Array.isArray(data.participants) ? data.participants : []);
      }

      async function removeParticipant(participant, button) {
        var ok = window.confirm(
          participant.displayName + "님을 방에서 내보낼까요? 토큰은 바로 사용할 수 없게 돼요. 지난 메시지는 남아요."
        );
        if (!ok) return;
        button.disabled = true;
        adminErrorEl.textContent = "";
        try {
          await api("/api/participants/" + encodeURIComponent(participant.id), { method: "DELETE" });
          await loadParticipants();
        } catch (error) {
          if (error && error.status === 401) handleAuthFailure();
          else {
            adminErrorEl.textContent = "내보내지 못했어요. 다시 시도해 주세요.";
            button.disabled = false;
          }
        }
      }

      function secretRow(label, value) {
        var wrap = document.createElement("div");
        var labelEl = document.createElement("div");
        labelEl.className = "secret-label";
        labelEl.textContent = label;
        var row = document.createElement("div");
        row.className = "secret-row";
        var code = document.createElement("code");
        code.textContent = value;
        var copy = document.createElement("button");
        copy.type = "button";
        copy.className = "ghost";
        copy.textContent = "복사";
        copy.addEventListener("click", async function () {
          try {
            await navigator.clipboard.writeText(value);
            copy.textContent = "복사됨";
          } catch (error) {
            var range = document.createRange();
            range.selectNodeContents(code);
            var selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            copy.textContent = "선택됨";
          }
          window.setTimeout(function () { copy.textContent = "복사"; }, 1600);
        });
        row.appendChild(code);
        row.appendChild(copy);
        wrap.appendChild(labelEl);
        wrap.appendChild(row);
        return wrap;
      }

      function showInviteResult(participant, inviteToken) {
        inviteResultEl.textContent = "";
        var intro = document.createElement("p");
        if (participant.kind === "agent") {
          intro.textContent = participant.displayName + " 초대 준비가 끝났어요. 아래 토큰을 에이전트의 보안 저장소에 등록해 주세요. 토큰이 포함된 URL은 사용하지 않습니다. 이 화면을 닫으면 토큰을 다시 볼 수 없어요.";
          inviteResultEl.appendChild(intro);
          inviteResultEl.appendChild(secretRow("토큰 (헤더 인증용)", inviteToken));
        } else {
          intro.textContent = participant.displayName + "님 초대 준비가 끝났어요. 아래 주소와 토큰을 전해 주세요. 이 화면을 닫으면 토큰을 다시 볼 수 없어요.";
          inviteResultEl.appendChild(intro);
          inviteResultEl.appendChild(secretRow("채팅방 주소", location.origin + "/"));
          inviteResultEl.appendChild(secretRow("입장 토큰", inviteToken));
        }
        inviteResultEl.hidden = false;
        inviteResultEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }

      adminToggleEl.addEventListener("click", async function () {
        if (!togglePanel(adminPanelEl, this)) return;
        adminErrorEl.textContent = "";
        try {
          await loadParticipants();
        } catch (error) {
          if (error && error.status === 401) handleAuthFailure();
          else adminErrorEl.textContent = "참여자 목록을 불러오지 못했어요.";
        }
      });

      inviteFormEl.addEventListener("submit", async function (event) {
        event.preventDefault();
        var displayName = inviteNameEl.value.trim();
        if (!displayName) {
          adminErrorEl.textContent = "이름을 입력해 주세요.";
          inviteNameEl.focus();
          return;
        }
        inviteSubmitEl.disabled = true;
        adminErrorEl.textContent = "";
        try {
          var body = { display_name: displayName, kind: inviteKindEl.value };
          var inviteId = inviteIdEl.value.trim();
          if (inviteId) body.id = inviteId;
          var data = await api("/api/participants", {
            method: "POST",
            body: JSON.stringify(body)
          });
          inviteNameEl.value = "";
          inviteIdEl.value = "";
          showInviteResult(data.participant, data.token);
          await loadParticipants();
        } catch (error) {
          if (error && error.status === 401) handleAuthFailure();
          else if (error && error.status === 409) {
            adminErrorEl.textContent = "이미 사용 중인 아이디예요. 다른 아이디를 입력해 주세요.";
          } else if (error && error.status === 400) {
            adminErrorEl.textContent = "입력을 확인해 주세요. 아이디는 영문 소문자로 시작하는 소문자·숫자·하이픈만 쓸 수 있어요.";
          } else {
            adminErrorEl.textContent = "초대 토큰을 만들지 못했어요. 다시 시도해 주세요.";
          }
        } finally {
          inviteSubmitEl.disabled = false;
        }
      });

      // --- login / entry ---------------------------------------------------
      async function enterRoom() {
        hideLogin();
        if (!signedIn()) {
          showLogin("");
          return;
        }
        await refresh(true);
        if (signedIn()) startPolling();
      }

      var sessionPath = "/api/browser-session";
      var browserHeader = { "x-office-browser": "1" };
      async function discoverSession() {
        var data = await api(sessionPath, { headers: browserHeader });
        browserProof = data.active ? data.csrf : "";
        if (browserProof) el("change-token").textContent = "로그아웃";
        return !!browserProof;
      }
      loginFormEl.addEventListener("submit", async function (event) {
        event.preventDefault();
        var submit = loginFormEl.querySelector("button");
        if (submit.disabled) return;
        var nextToken = tokenInputEl.value.trim();
        if (!nextToken) {
          loginErrorEl.textContent = "사용자 토큰을 붙여넣어 주세요.";
          tokenInputEl.focus();
          return;
        }
        if (el("remember").checked) {
          submit.disabled = true;
          try {
            await api(sessionPath, {
              method: "POST",
              headers: { "x-office-browser": "1", "authorization": "Bearer " + nextToken }
            });
            // Verify that this browser accepted the Secure cookie.
            if (!await discoverSession()) throw new Error("Missing cookie");
          } catch (err) {
            loginErrorEl.textContent = "로그인 유지 실패. 사람 계정 토큰, HTTPS와 쿠키 허용 여부를 확인하세요.";
            return;
          } finally { submit.disabled = false; }
        } else {
          token = nextToken;
        }
        enterRoom();
      });

      el("change-token").addEventListener("click", async function () {
        if (browserProof) {
          try { await api(sessionPath, { method: "DELETE" }); }
          catch (err) {
            if (err.status !== 401) {
              window.alert("로그아웃이 확인되지 않았습니다. 연결을 확인하고 다시 시도하세요.");
              return;
            }
          }
        }
        window.location.reload();
      });

      document.addEventListener("visibilitychange", function () {
        if (!document.hidden && signedIn()) { refresh(false); startPolling(); }
      });
      window.addEventListener("pageshow", function (event) {
        if (event.persisted) return window.location.reload();
        if (signedIn()) { refresh(false); startPolling(); }
      });

      try {
        renderMessages(false);
        discoverSession().then(function (active) {
          if (active) enterRoom();
          else showLogin("");
        }).catch(function () { showLogin("저장된 로그인 상태를 확인할 수 없습니다."); });
      } catch (initError) {
        if (window.__duetShowError) {
          window.__duetShowError(initError && initError.message ? initError.message : initError);
        }
        showLogin("");
      }
    })();
  </script>
</body>
</html>`;

// Compute hashes only over the trusted, static page. No request or database
// values may be interpolated into CHAT_PAGE. Cache strings, never request I/O.
let chatPolicy: string | undefined;
async function contentPolicy(): Promise<string> {
  if (chatPolicy) return chatPolicy;
  const hashes = { script: [] as string[], style: [] as string[] };
  for (const [, tag, source] of CHAT_PAGE.matchAll(/<(script|style)>([\s\S]*?)<\/\1>/g)) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
    const hash = btoa(String.fromCharCode(...new Uint8Array(digest)));
    hashes[tag as keyof typeof hashes].push(`'sha256-${hash}'`);
  }
  chatPolicy =
    `default-src 'none'; script-src ${hashes.script.join(" ")}; style-src ${hashes.style.join(" ")}; ` +
    "connect-src 'self'; img-src data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  return chatPolicy;
}

export async function chatPageResponse(request: Request): Promise<Response> {
  return new Response(request.method === "HEAD" ? null : CHAT_PAGE, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store, no-cache, must-revalidate",
      pragma: "no-cache",
      expires: "0",
      "content-security-policy": await contentPolicy(),
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
    },
  });
}
