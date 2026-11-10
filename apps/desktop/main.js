// salesUp Capture — desktop (fase 2)
//
// Twee capture-modi, automatisch gekozen:
//  A. Recall.ai Desktop SDK (volledige systeemaudio, detectie van Zoom, Google
//     Meet, Teams, Slack — zonder bot). Actief zodra het npm-package
//     @recallai/desktop-sdk geïnstalleerd is én RECALL_API_KEY als Edge
//     Function secret staat (token wordt server-side aangemaakt).
//  B. Fallback (Plaud-principe): microfoon-opname + eigen procesdetectie van
//     meeting-apps. Werkt zonder Recall-account.
//
// De app draait in de menubalk/tray en joint nooit de meeting.

const { app, BrowserWindow, Tray, Menu, Notification, nativeImage, ipcMain, shell } = require('electron');
const { exec } = require('child_process');
const path = require('path');

// Regio van je Recall-account — EU (account aangemaakt 2026-06-11).
const RECALL_SDK_API_URL = process.env.RECALL_API_URL || 'https://eu-central-1.recall.ai';

let RecallAiSdk = null;
try { RecallAiSdk = require('@recallai/desktop-sdk'); } catch (_) { /* fallback-modus B */ }

let win = null;
let tray = null;
let meetingActive = false;
let recordingState = 'idle'; // gespiegeld vanuit de renderer
let quitting = false;

// Recall-staat: per meeting-window het realtime-transcript en metadata
const recall = { segments: {}, tokens: {}, titles: {} };

const MEETING_PROCESSES = [
  { match: /zoom\.us|Zoom\.exe|CptHost/i, platform: 'zoom' },
  { match: /Microsoft Teams|ms-teams|Teams\.exe/i, platform: 'teams' },
  { match: /Webex|ptoneclk/i, platform: 'webex' },
  { match: /Slack.*huddle/i, platform: 'slack' },
];

function createWindow(show = true) {
  win = new BrowserWindow({
    width: 420,
    height: 760, // huisstijl (okt 2026): hoofdscherm past zonder scrollen
    resizable: false,
    show,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile('renderer.html');
  win.on('close', (e) => {
    // naar tray i.p.v. afsluiten — opnames mogen niet sneuvelen door een kruisje.
    // Altijd verbergen: de renderer bevat de opname-/uploadlogica en moet
    // blijven leven voor meetingdetectie. Afsluiten gaat via app.exit (tray).
    if (quitting) return;
    e.preventDefault();
    win.hide();
  });
  win.on('closed', () => { win = null; });
}

// Het hoofdvenster kan gesloten (destroyed) zijn terwijl de app in de tray
// doorloopt — maak het dan opnieuw aan i.p.v. tegen een destroyed object te
// praten ("Object has been destroyed").
function ensureWindow() {
  if (!win || win.isDestroyed()) createWindow(false);
}

function showWindow() {
  ensureWindow();
  win.show();
  win.focus();
}

// Veilig naar de renderer sturen; als het venster net opnieuw is aangemaakt
// wachten we tot de pagina geladen is, anders gaat het bericht verloren.
function sendToRenderer(channel, payload) {
  ensureWindow();
  const w = win;
  if (w.webContents.isLoading()) {
    w.webContents.once('did-finish-load', () => {
      if (!w.isDestroyed()) w.webContents.send(channel, payload);
    });
  } else {
    w.webContents.send(channel, payload);
  }
}

function createTray() {
  const icon = nativeImage.createFromDataURL(
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAVklEQVQ4y2NgGAWjYBSMAv0DxgYGhv8EMSOaASYGBgb/CWADhmEYxn8C2AA1DEDXjG4ARQaQ5AVKDSDJC5QaQJIXKDWAJC9QagBJXqDUAJK8MApGwSgAAJxlEgGq5fpRAAAAAElFTkSuQmCC'
  );
  tray = new Tray(icon);
  tray.setToolTip('salesUp Capture');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open salesUp Capture', click: () => showWindow() },
    { type: 'separator' },
    { label: 'Afsluiten', click: () => { app.exit(0); } },
  ]));
  tray.on('click', () => showWindow());
}

function notifyMeeting(platform, onClick) {
  const n = new Notification({
    title: 'Meeting gedetecteerd',
    body: `Er lijkt een ${platform}-meeting te starten. Klik om de opname te starten.`,
  });
  n.on('click', () => { showWindow(); onClick && onClick(); });
  n.show();
}

// ── Modus A: Recall.ai Desktop SDK ──────────────────────────────────────────
function initRecallSdk() {
  RecallAiSdk.init({
    api_url: RECALL_SDK_API_URL,
    // Zonder deze permissies ziet de SDK geen meetings — macOS toont bij de
    // eerste start de systeemprompts (schermopname/toegankelijkheid/audio).
    acquirePermissionsOnStartup: ['accessibility', 'screen-capture', 'system-audio', 'microphone'],
  });

  RecallAiSdk.addEventListener('permission-status', (evt) => {
    console.log('Recall permission:', evt.permission, evt.status);
    sendToRenderer('recall-permission', { permission: evt.permission, status: evt.status });
  });

  RecallAiSdk.addEventListener('meeting-detected', (evt) => {
    const windowId = evt.window?.id;
    const platform = evt.window?.platform || 'meeting';
    if (!windowId) return;
    recall.segments[windowId] = recall.segments[windowId] || [];
    notifyMeeting(platform, () =>
      sendToRenderer('recall-meeting-detected', { windowId, platform, viaClick: true }));
    sendToRenderer('recall-meeting-detected', { windowId, platform, viaClick: false });
  });

  RecallAiSdk.addEventListener('meeting-updated', (evt) => {
    const windowId = evt.window?.id;
    if (windowId && evt.window?.title) {
      recall.titles[windowId] = evt.window.title;
      sendToRenderer('recall-meeting-updated', { windowId, title: evt.window.title });
    }
  });

  RecallAiSdk.addEventListener('realtime-event', (evt) => {
    if (evt.event !== 'transcript.data' || !evt.data?.data) return;
    const windowId = evt.window?.id;
    if (!windowId) return;
    const words = evt.data.data.words || [];
    if (words.length === 0) return;
    const speaker = evt.data.data.participant?.name || null;
    const text = words.map((w) => w.text).join(' ').trim();
    if (!text) return;
    (recall.segments[windowId] = recall.segments[windowId] || []).push({
      speaker, text, start_s: null, end_s: null,
    });
  });

  RecallAiSdk.addEventListener('recording-ended', async (evt) => {
    const windowId = evt.window?.id;
    if (!windowId) return;
    // upload van de audio naar Recall gebeurt automatisch tijdens de opname
    sendToRenderer('recall-recording-ended', {
      windowId,
      segments: recall.segments[windowId] || [],
      title: recall.titles[windowId] || null,
    });
    delete recall.segments[windowId];
    delete recall.tokens[windowId];
  });

  RecallAiSdk.addEventListener('error', (evt) => {
    console.error('RecallAI SDK error:', evt);
    sendToRenderer('recall-error', { message: `${evt.type}: ${evt.message}` });
  });
}

ipcMain.handle('open-external', (_e, url) => { shell.openExternal(url); return true; });
ipcMain.handle('recall-available', () => !!RecallAiSdk);
ipcMain.handle('recall-request-permission', async (_e, { permission }) => {
  await RecallAiSdk.requestPermission(permission);
  return true;
});
ipcMain.handle('recall-start', async (_e, { windowId, uploadToken }) => {
  recall.tokens[windowId] = uploadToken;
  await RecallAiSdk.startRecording({ windowId, uploadToken });
  return true;
});
ipcMain.handle('recall-stop', async (_e, { windowId }) => {
  await RecallAiSdk.stopRecording({ windowId });
  return true;
});

// ── Modus B: fallback-procesdetectie (alleen zonder Recall SDK) ─────────────
function pollMeetings() {
  const cmd = process.platform === 'win32' ? 'tasklist' : 'ps -axo comm=,args=';
  exec(cmd, { maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
    if (err) return;
    const hit = MEETING_PROCESSES.find((m) => m.match.test(stdout));
    const nowActive = !!hit;
    if (nowActive && !meetingActive && recordingState === 'idle') {
      notifyMeeting(hit.platform, () =>
        sendToRenderer('meeting-detected', { platform: hit.platform }));
      sendToRenderer('meeting-hint', { platform: hit.platform });
    }
    if (!nowActive && meetingActive && recordingState === 'recording') {
      sendToRenderer('meeting-ended', {});
    }
    meetingActive = nowActive;
  });
}

ipcMain.on('recording-state', (_e, state) => {
  recordingState = state;
  if (tray) tray.setToolTip(state === 'recording' ? 'salesUp Capture — ● OPNAME LOOPT' : 'salesUp Capture');
});

app.whenReady().then(() => {
  createWindow();
  createTray();
  if (RecallAiSdk) {
    initRecallSdk();
  } else {
    setInterval(pollMeetings, 10_000);
    pollMeetings();
  }
});

app.on('before-quit', () => { quitting = true; });

// Geen app.quit: de app blijft in de tray draaien, ook als het venster weg is.
app.on('window-all-closed', () => {});
