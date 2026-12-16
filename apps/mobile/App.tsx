// salesUp Capture — iOS/Android app
// Huisstijl salesUp (okt 2026): navy, oranje, Poppins; tabs Opnemen, Meetings, Instellingen.
// Kernidee: opnemen moet in één gebaar kunnen.
//  - Groot één-tik opnameveld op het hoofdscherm.
//  - Snelstart via deep link salesupcapture://record → opent de app en start
//    meteen (koppelbaar aan Back Tap, Action Button, Siri of Bedieningspaneel
//    via de iOS Opdrachten-app — "Open URL salesupcapture://record").
//  - Staande consent-instelling (zoals afgesproken) zodat snelstart GDPR-proof
//    blijft: de gebruiker bevestigt één keer dat hij gesprekspartners informeert.
// Backend: ingest context/start/append/reupload/complete/match_orphans, bot_start,
// calendar-oauth.
// Uploads lopen via een duurzame wachtrij (src/uploadQueue.ts): een opname gaat
// nooit meer verloren als het versturen mislukt of de app gesloten wordt.

import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  ActivityIndicator, Alert, Animated, AppState, Easing, Image, KeyboardAvoidingView, Linking, Platform, Pressable,
  RefreshControl, ScrollView, StyleSheet, Switch, Text, TextInput, View,
} from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { useFonts } from 'expo-font';
// Enkel de gebruikte gewichten importeren (de hoofdmodule bundelt alle 18 varianten).
import { Poppins_400Regular } from '@expo-google-fonts/poppins/400Regular';
import { Poppins_500Medium } from '@expo-google-fonts/poppins/500Medium';
import { Poppins_600SemiBold } from '@expo-google-fonts/poppins/600SemiBold';
import { Poppins_700Bold } from '@expo-google-fonts/poppins/700Bold';
import { Poppins_800ExtraBold } from '@expo-google-fonts/poppins/800ExtraBold';
import { Poppins_900Black } from '@expo-google-fonts/poppins/900Black';
import { StatusBar } from 'expo-status-bar';
import { useAudioRecorder, AudioModule, RecordingPresets, setAudioModeAsync } from 'expo-audio';
import type { RecordingOptions } from 'expo-audio';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
// Legacy-import: uploadAsync (streaming PUT, ideaal voor grote audio) is in
// expo-file-system SDK 54+ uit de hoofd-entry weggehaald en gooit daar nu een
// deprecation-fout. De legacy-API blijft volledig werken met dezelfde signatuur.
import * as FileSystem from 'expo-file-system/legacy';
import * as Notifications from 'expo-notifications';
import Constants from 'expo-constants';
import 'react-native-url-polyfill/auto';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createClient, Session } from '@supabase/supabase-js';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './src/config';
import {
  ingest, processQueue, subscribe, enqueueSegment, enqueueRescued, finalizeGroup, removeGroup,
  getQueue, newLocalId, setCurrentGroupId, getCurrentGroupId, maybeNotify, scanOrphans,
  QueueGroup, QueueState, OrphanFile,
} from './src/uploadQueue';

// Toon meeting-herinneringen ook als de app open is.
Notifications.setNotificationHandler({
  handleNotification: async () => ({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false }),
});

// Vraag pushrechten, haal de Expo-token en registreer 'm bij de backend.
async function registerForPush(accessToken: string) {
  try {
    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync('meetings', {
        name: 'Meetings', importance: Notifications.AndroidImportance.HIGH, sound: 'default',
      });
    }
    const cur = await Notifications.getPermissionsAsync();
    let granted = cur.granted || cur.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL;
    if (!granted) granted = (await Notifications.requestPermissionsAsync()).granted;
    if (!granted) return;
    const projectId = (Constants?.expoConfig as any)?.extra?.eas?.projectId;
    const token = (await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined)).data;
    if (!token) return;
    await fetch(`${SUPABASE_URL}/functions/v1/register-push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ token }),
    });
  } catch { /* push is best-effort */ }
}

const C = {
  navy: '#193C6C', navyDark: '#151E35', orange: '#EF7D00', orangeSoft: '#FDF3EA', orangeLine: '#F6D9BC',
  bg: '#F5F6FA', surface: '#ffffff', ink: '#1D2433', muted: '#6B7280', line: '#E1E6EF', blueTint: '#EEF2F8',
  green: '#15803D', greenTint: '#E8F6EE', red: '#E0322B', redTint: '#FDECEC',
};
// Poppins-gewichten (in React Native kiest fontWeight geen gewicht van een eigen font).
const F = {
  r: 'Poppins_400Regular', m: 'Poppins_500Medium', s: 'Poppins_600SemiBold', b: 'Poppins_700Bold', x: 'Poppins_800ExtraBold', k: 'Poppins_900Black',
};
const TOP = (Constants.statusBarHeight || (Platform.OS === 'ios' ? 47 : 24)) + 12;

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { storage: AsyncStorage, autoRefreshToken: true, persistSession: true, detectSessionInUrl: false },
});

type Ctx = { role: string; participant_id: string | null; orgs: { id: string; name: string }[] };
type RecordingType = 'in_person' | 'phone' | 'video_meeting';
const TYPE_LABELS: Record<RecordingType, string> = {
  in_person: 'Fysieke meeting', phone: 'Telefoon (speaker)', video_meeting: 'Videocall',
};

// Spraakpreset: mono AAC ~64 kbps @ 44,1 kHz (HIGH_QUALITY was stereo 128 kbps →
// ~70 MB per 75 min; dit halveert de bestandsgrootte en ruim genoeg voor spraak/
// transcriptie). numberOfChannels/bitRate staan op het hoogste niveau: expo-audio
// past die toe op iOS én Android (de platform-subobjecten kennen die velden niet).
// directory 'document': iOS/Android mogen de documentmap — anders dan de cache —
// niet zelf opruimen bij plaatsgebrek.
const SPEECH_PRESET: RecordingOptions = {
  ...RecordingPresets.HIGH_QUALITY,
  directory: 'document',
  sampleRate: 44100,
  numberOfChannels: 1,
  bitRate: 64000,
  ios: { ...RecordingPresets.HIGH_QUALITY.ios, sampleRate: 44100 },
  android: { ...RecordingPresets.HIGH_QUALITY.android, sampleRate: 44100 },
};

// Automatische segment-rotatie tijdens lange opnames: elke SEGMENT_MINUTES wordt
// het huidige deel afgesloten en meteen een nieuw deel gestart (zelfde opname/
// groep). Het afgewerkte deel gaat al op de achtergrond de wachtrij in, zodat een
// lange meeting nooit één reusbestand wordt en bij een crash hooguit het laatste
// deel verloren gaat. Enkel terwijl de app op de voorgrond staat (anders bij de
// volgende kans). ⚠️ Vereist test op een echt toestel (iOS én Android): bij de
// rotatie valt een kort audiogat (~0,1–0,5 s). Zet ROTATION_ENABLED op false om
// uit te schakelen.
const ROTATION_ENABLED = true;
const SEGMENT_MINUTES = 20;

async function getToken(): Promise<string | null> {
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? null;
}
const runQueue = () => processQueue({ getToken });

const fmtDate = (iso: string | number) =>
  new Date(iso).toLocaleString('nl-BE', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const fmtMb = (bytes: number) => (bytes / 1_000_000).toFixed(bytes >= 10_000_000 ? 0 : 1);
const fmtShort = (iso: string) => {
  const d = new Date(iso);
  return `${d.toLocaleDateString('nl-BE', { day: 'numeric', month: 'short' }).replace('.', '')} · ${d.toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit' })}`;
};
type MeetingRow = { id: string; title: string | null; recording_type: string; started_at: string; duration_seconds: number | null; status: string };

type OrphanMatch = {
  recording_id: string; org_id: string; status: string; has_file: boolean;
  storage_path: string | null; started_at: string; title: string | null; recording_type: RecordingType;
} | null;
type OrphanItem = OrphanFile & { match: OrphanMatch };
type GroupMeta = { localId: string; orgId: string; recType: RecordingType; title: string | null; startedAt: string };

export default function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [booting, setBooting] = useState(true);
  const [fontsLoaded, fontError] = useFonts({
    Poppins_400Regular, Poppins_500Medium, Poppins_600SemiBold, Poppins_700Bold, Poppins_800ExtraBold, Poppins_900Black,
  });

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => { setSession(data.session); setBooting(false); });
    const { data: sub } = supabase.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => sub.subscription.unsubscribe();
  }, []);

  // Push registreren zodra er een sessie is.
  useEffect(() => { if (session?.access_token) registerForPush(session.access_token); }, [session?.access_token]);

  // Tik op een meeting-herinnering → open de opnamemodus (via de bestaande deep link).
  useEffect(() => {
    const sub = Notifications.addNotificationResponseReceivedListener((resp) => {
      const data = resp.notification.request.content.data as any;
      if (data?.type === 'record') Linking.openURL('salesupcapture://record').catch(() => {});
    });
    return () => sub.remove();
  }, []);

  // Fonts laden mag de app nooit blokkeren: bij een fout val je terug op het systeemfont.
  if (booting || (!fontsLoaded && !fontError)) return <View style={[styles.screen, styles.center, { backgroundColor: C.navy }]}><ActivityIndicator color={C.orange} size="large" /></View>;
  return (
    <View style={styles.screen}>
      {session ? <Recorder session={session} /> : <Login />}
    </View>
  );
}

// ── Login (+ wachtwoord-reset via e-mailcode) ─────────────────────────────────
type LoginMode = 'login' | 'reset_request' | 'reset_verify';

function Login() {
  const [mode, setMode] = useState<LoginMode>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');

  async function submit() {
    setBusy(true); setError('');
    const { error: err } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
    if (err) setError('Inloggen mislukt. Controleer je e-mailadres en wachtwoord.');
    setBusy(false);
  }

  // Stap 1: verstuur een code naar de mailbox.
  async function requestCode() {
    if (!email.trim()) { setError('Vul eerst je e-mailadres in.'); return; }
    setBusy(true); setError(''); setInfo('');
    const { error: err } = await supabase.auth.resetPasswordForEmail(email.trim());
    if (err) setError(/rate|limit|seconds/i.test(err.message || '')
      ? 'Te veel pogingen. Wacht even en probeer opnieuw.'
      : 'Kon geen code versturen. Controleer je e-mailadres.');
    else { setMode('reset_verify'); setInfo('We stuurden een code naar je mailbox.'); }
    setBusy(false);
  }

  // Stap 2: verifieer de code en zet meteen het nieuwe wachtwoord.
  async function verifyAndSet() {
    if (code.trim().length < 4 || newPassword.length < 8) {
      setError('Vul de code uit de e-mail in en een wachtwoord van minstens 8 tekens.'); return;
    }
    setBusy(true); setError(''); setInfo('');
    const { error: vErr } = await supabase.auth.verifyOtp({ email: email.trim(), token: code.trim(), type: 'recovery' });
    if (vErr) { setError('Code ongeldig of verlopen. Vraag een nieuwe aan.'); setBusy(false); return; }
    const { error: uErr } = await supabase.auth.updateUser({ password: newPassword });
    if (uErr) { setError('Kon het wachtwoord niet instellen. Probeer opnieuw.'); setBusy(false); return; }
    // Sessie is nu actief → onAuthStateChange opent de app automatisch.
  }

  function backToLogin() {
    setMode('login'); setError(''); setInfo(''); setCode(''); setNewPassword('');
  }

  const fieldProps = { placeholderTextColor: 'rgba(255,255,255,0.45)', style: styles.darkInput };
  return (
    <View style={styles.navyScreen}>
      <StatusBar style="light" />
      <Lines />
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={styles.loginWrap} keyboardShouldPersistTaps="handled">
          <View>
            <Logo light height={36} />
            <View style={{ marginTop: 52 }}>
              <View style={[styles.tb, styles.tbOrange]}><Text style={styles.tbOrangeText}>NEEM OP,</Text></View>
              <View style={[styles.tb, styles.tbWhite]}><Text style={styles.tbWhiteText}>WIJ DOEN DE{'\n'}REST</Text></View>
            </View>
          </View>

          <View style={{ marginTop: 40 }}>
            {mode !== 'login' && (
              <Text style={styles.loginSub}>
                {mode === 'reset_request' ? 'Wachtwoord opnieuw instellen' : 'Voer de code in en kies een nieuw wachtwoord'}
              </Text>
            )}
            {error ? <Text style={styles.loginError}>{error}</Text> : null}
            {info ? <Text style={styles.loginInfo}>{info}</Text> : null}

            {mode !== 'reset_verify' && (
              <IconField icon="mail">
                <TextInput {...fieldProps} placeholder="E-mailadres" autoCapitalize="none" keyboardType="email-address"
                  value={email} onChangeText={setEmail} />
              </IconField>
            )}
            {mode === 'login' && (
              <IconField icon="lock">
                <TextInput {...fieldProps} placeholder="Wachtwoord" secureTextEntry value={password} onChangeText={setPassword} />
              </IconField>
            )}
            {mode === 'reset_verify' && (
              <>
                <IconField icon="hash">
                  <TextInput {...fieldProps} placeholder="Code uit de e-mail" autoCapitalize="none" autoCorrect={false}
                    value={code} onChangeText={setCode} />
                </IconField>
                <IconField icon="lock">
                  <TextInput {...fieldProps} placeholder="Nieuw wachtwoord (min. 8 tekens)" secureTextEntry
                    value={newPassword} onChangeText={setNewPassword} />
                </IconField>
              </>
            )}

            <Pressable style={[styles.btnOrange, { marginTop: 8 }, busy && styles.disabled]} disabled={busy}
              onPress={mode === 'login' ? submit : mode === 'reset_request' ? requestCode : verifyAndSet}>
              <Text style={styles.btnText}>
                {busy ? 'Bezig…' : mode === 'login' ? 'Inloggen' : mode === 'reset_request' ? 'Stuur code' : 'Wachtwoord instellen'}
              </Text>
            </Pressable>

            {mode === 'login' && (
              <Pressable style={styles.lightLinkBtn} onPress={() => { setMode('reset_request'); setError(''); }}>
                <Text style={styles.lightLink}>Wachtwoord vergeten?</Text>
              </Pressable>
            )}
            {mode === 'reset_verify' && (
              <Pressable style={styles.lightLinkBtn} onPress={requestCode} disabled={busy}>
                <Text style={styles.lightLink}>Geen code ontvangen? Stuur opnieuw</Text>
              </Pressable>
            )}
            {mode !== 'login' && (
              <Pressable style={styles.lightLinkBtn} onPress={backToLogin}><Text style={styles.lightLink}>Terug naar inloggen</Text></Pressable>
            )}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

const LOGO_RATIO = 600 / 249;
function Logo({ light, height = 28 }: { light?: boolean; height?: number }) {
  return (
    <Image source={light ? require('./assets/brand/logo-wit.png') : require('./assets/brand/logo-navy.png')}
      style={{ height, width: height * LOGO_RATIO }} resizeMode="contain" accessibilityLabel="salesUp" />
  );
}

// Diagonale lijnen over de navy achtergrond (zoals de zijbalk van het trainingsplatform).
function Lines() {
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      {Array.from({ length: 18 }, (_, i) => (
        <View key={i} style={{ position: 'absolute', top: -200, bottom: -200, left: i * 44 - 120, width: 1,
          backgroundColor: 'rgba(255,255,255,0.05)', transform: [{ rotate: '24deg' }] }} />
      ))}
    </View>
  );
}

function IconField({ icon, children }: { icon: any; children: React.ReactNode }) {
  return (
    <View style={styles.darkField}>
      <Feather name={icon} size={16} color="rgba(255,255,255,0.7)" style={{ marginLeft: 14 }} />
      {children}
    </View>
  );
}

// Golfvorm tijdens de opname (decoratief, beweegt zolang er opgenomen wordt).
function Wave({ running }: { running: boolean }) {
  const v = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!running) { v.stopAnimation(); return; }
    const loop = Animated.loop(Animated.timing(v, { toValue: 1, duration: 1400, easing: Easing.linear, useNativeDriver: true }));
    loop.start();
    return () => loop.stop();
  }, [running, v]);
  return (
    <View style={styles.wave}>
      {Array.from({ length: 34 }, (_, i) => {
        const base = 0.35 + ((i * 37) % 60) / 100;
        const scaleY = v.interpolate({ inputRange: [0, 0.5, 1], outputRange: [base, i % 3 === 0 ? 0.3 : 1, base] });
        return <Animated.View key={i} style={[styles.waveBar, { opacity: running ? 1 : 0.4, transform: [{ scaleY }] }]} />;
      })}
    </View>
  );
}

// ── Recorder ─────────────────────────────────────────────────────────────────
function Recorder({ session }: { session: Session }) {
  const [ctx, setCtx] = useState<Ctx | null>(null);
  const [ctxError, setCtxError] = useState('');
  const [clientId, setClientId] = useState('');
  const [recType, setRecType] = useState<RecordingType>('in_person');
  const [title, setTitle] = useState('');
  const [standingConsent, setStandingConsent] = useState(false);
  const [quickStart, setQuickStart] = useState(false);
  const [botUrl, setBotUrl] = useState('');
  const [botBusy, setBotBusy] = useState(false);

  // Stabiele statusListener → delegeert naar de laatste handler (via ref) zodat
  // hij altijd de actuele state ziet. Vangt systeem-interrupties (telefoon-
  // oproep, media-daemon-reset) op de opnamesessie.
  const onStatusRef = useRef<(s: any) => void>(() => {});
  const tickRef = useRef<() => void>(() => {}); // elke seconde tijdens de opname (rotatie-check)
  const recorder = useAudioRecorder(SPEECH_PRESET, (status) => onStatusRef.current?.(status));
  const recordingActive = useRef(false);
  const interruptedRef = useRef(false); // true = opname onderbroken (bv. oproep), klaar om te hervatten
  const restoredRef = useRef(false);    // onderbroken opname teruggezet na herstart → NIET automatisch hervatten
  // Huidige opname (groep in de upload-wachtrij). Alle segmenten van één opname
  // hangen aan dezelfde localId; ook bewaard in AsyncStorage (herstart-proof).
  const groupRef = useRef<GroupMeta | null>(null);
  const groupDurRef = useRef(0);        // som van de al afgewerkte segmentduren
  const segStartRef = useRef(0);        // start (ms) van het lopende segment
  const rotatingRef = useRef<Promise<void> | null>(null);
  const pausedRef = useRef(false);      // opname gepauzeerd door de gebruiker
  const pauseStartRef = useRef(0);      // start (ms) van de lopende pauze
  const pausedMsRef = useRef(0);        // som van de pauzes in het lopende segment
  const [paused, setPaused] = useState(false);
  const [tab, setTab] = useState<'record' | 'meetings' | 'settings'>('record');
  const [seconds, setSeconds] = useState(0);
  const [phase, setPhase] = useState<'idle' | 'recording' | 'uploading' | 'done' | 'failed' | 'interrupted'>('idle');
  const phaseRef = useRef(phase);
  const [message, setMessage] = useState('');
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const clientIdRef = useRef('');
  const consentRef = useRef(false);
  const recTypeRef = useRef<RecordingType>('in_person');
  const titleRef = useRef('');
  const [queue, setQueue] = useState<QueueGroup[]>([]);
  const [qState, setQState] = useState<QueueState>({ busy: false, progress: null });
  const [orphans, setOrphans] = useState<OrphanItem[]>([]);

  useEffect(() => { clientIdRef.current = clientId; }, [clientId]);
  useEffect(() => { consentRef.current = standingConsent; }, [standingConsent]);
  useEffect(() => { recTypeRef.current = recType; }, [recType]);
  useEffect(() => { titleRef.current = title; }, [title]);
  useEffect(() => { phaseRef.current = phase; }, [phase]);

  // instellingen laden
  useEffect(() => {
    (async () => {
      const [sc, qs] = await Promise.all([
        AsyncStorage.getItem('standingConsent'), AsyncStorage.getItem('quickStart'),
      ]);
      if (sc === '1') setStandingConsent(true);
      if (qs === '1') setQuickStart(true);
    })();
  }, []);
  const persist = (k: string, v: boolean) => AsyncStorage.setItem(k, v ? '1' : '0');

  // context laden
  useEffect(() => {
    (async () => {
      try {
        const json = await ingest('context', {}, session.access_token);
        setCtx(json);
        if (json.orgs?.length === 1) setClientId(json.orgs[0].id);
        else {
          // Bij meerdere klanten: de laatst gekozen klant opnieuw voorstellen.
          const last = await AsyncStorage.getItem('lastClientId');
          if (last && json.orgs?.some((o: any) => o.id === last)) setClientId(last);
        }
      } catch (e: any) {
        setCtxError(e.message === 'unauthorized'
          ? 'Geen toegang: dit account is niet gekoppeld aan salesUp Capture.'
          : `Kon profiel niet laden: ${e.message}`);
      }
    })();
  }, [session.access_token]);

  // ── Upload-wachtrij: UI volgen + verwerken zodra er een sessie is ─────────
  useEffect(() => subscribe((q, s) => { setQueue(q); setQState(s); }), []);
  useEffect(() => { runQueue(); }, [session.access_token]);

  // Onderbroken opname van een vorige app-sessie terugzetten (bv. app gesloten na
  // een oproep): zelfde groep, zodat Hervatten verder opneemt in DEZELFDE opname.
  // Na 12 uur hervat niemand nog → automatisch afronden met wat er is.
  useEffect(() => {
    (async () => {
      const id = await getCurrentGroupId();
      if (!id || recordingActive.current) return;
      const g = (await getQueue()).find((x) => x.localId === id);
      if (!g || g.finalized) { await setCurrentGroupId(null); return; }
      if (Date.now() - new Date(g.updatedAt).getTime() > 12 * 3600_000) {
        await finalizeGroup(id); await setCurrentGroupId(null); runQueue(); return;
      }
      groupRef.current = { localId: g.localId, orgId: g.orgId, recType: g.recType, title: g.title, startedAt: g.startedAt };
      groupDurRef.current = g.segments.reduce((sum, sg) => sum + (sg.duration || 0), 0);
      interruptedRef.current = true;
      restoredRef.current = true;
      setRecType(g.recType);
      if (g.title) setTitle(g.title);
      setPhase('interrupted');
      setMessage('Je vorige opname werd onderbroken (de app werd afgesloten). Het opgenomen deel is bewaard. Tik op Hervatten om verder op te nemen in dezelfde opname, of rond af.');
    })();
  }, []);

  // Orphan recovery: audiobestanden op het toestel die niet in de wachtrij staan
  // (bv. een mislukte upload uit een oudere app-versie, zoals het incident van
  // 2026-09-28). De server koppelt ze aan een bestaande opname (redden via
  // reupload), meldt dat ze al verstuurd zijn (verbergen) of kent ze niet
  // (aanbieden als nieuwe opname).
  const scanForOrphans = useCallback(async () => {
    if (recordingActive.current) return;
    try {
      const files = await scanOrphans([recorder.uri]);
      if (files.length === 0) { setOrphans([]); return; }
      const token = await getToken();
      if (!token) return;
      const res = await ingest('match_orphans', {
        files: files.map((f) => ({ key: f.uri, modified_at: new Date(f.modifiedAt).toISOString(), size: f.size })),
      }, token);
      const byKey = new Map<string, OrphanMatch>((res.matches ?? []).map((m: any) => [m.key, m.match]));
      const items: OrphanItem[] = [];
      for (const f of files) {
        const m = byKey.get(f.uri) ?? null;
        if (m && (m.has_file || !['pending_upload', 'error'].includes(m.status))) continue; // al verstuurd
        items.push({ ...f, match: m });
      }
      setOrphans(items);
    } catch { /* offline of serverfout: volgende opstart opnieuw */ }
  }, []);
  useEffect(() => { if (ctx) scanForOrphans(); }, [ctx, scanForOrphans]);

  async function sendOrphan(o: OrphanItem) {
    try {
      if (o.match) {
        await enqueueRescued({
          uri: o.uri, orgId: o.match.org_id, recType: o.match.recording_type, title: o.match.title,
          startedAt: o.match.started_at, duration: o.estDuration,
          recordingId: o.match.recording_id, storagePath: o.match.storage_path,
        });
      } else {
        const org = clientIdRef.current;
        if (!org) { Alert.alert('Kies een klant', 'Kies op het tabblad Opnemen voor welke klant deze opname is.'); return; }
        await enqueueRescued({
          uri: o.uri, orgId: org, recType: recTypeRef.current, title: 'Herstelde opname',
          startedAt: new Date(o.modifiedAt - o.estDuration * 1000).toISOString(), duration: o.estDuration,
        });
      }
      setOrphans((list) => list.filter((x) => x.uri !== o.uri));
      runQueue();
    } catch (e: any) { Alert.alert('Versturen', e.message); }
  }

  function deleteOrphan(o: OrphanItem) {
    Alert.alert('Opname verwijderen?', 'Dit audiobestand wordt definitief van dit toestel verwijderd en kan daarna niet meer verstuurd worden.', [
      { text: 'Annuleren', style: 'cancel' },
      { text: 'Verwijderen', style: 'destructive', onPress: async () => {
        await FileSystem.deleteAsync(o.uri, { idempotent: true }).catch(() => {});
        setOrphans((list) => list.filter((x) => x.uri !== o.uri));
      } },
    ]);
  }

  // Duur van het lopende segment zonder de pauzes.
  const segDur = () => {
    const pausedNow = pausedRef.current ? Date.now() - pauseStartRef.current : 0;
    return Math.max(0, Math.round((Date.now() - segStartRef.current - pausedMsRef.current - pausedNow) / 1000));
  };
  const resetPause = () => { pausedRef.current = false; pausedMsRef.current = 0; pauseStartRef.current = 0; setPaused(false); };

  // Afgewerkt segment → duurzaam in de wachtrij (bestand wordt verhuisd naar
  // documentDirectory/pending/). finalize=true: laatste segment van de opname.
  async function finishSegment(uri: string, dur: number, finalize: boolean) {
    const meta = groupRef.current;
    if (!meta) return;
    groupDurRef.current += dur;
    await enqueueSegment(meta, uri, dur, finalize);
    if (finalize) { groupRef.current = null; groupDurRef.current = 0; await setCurrentGroupId(null); }
  }

  const start = useCallback(async (opts?: { fromDeepLink?: boolean; resume?: boolean }) => {
    if (recordingActive.current) {
      if (phaseRef.current === 'recording') return; // al bezig
      recordingActive.current = false; // achtergebleven vlag van een vorige opname: niet stil blijven weigeren
    }
    try {
      await startRecording(opts);
    } catch {
      // Vlak na het openen van de app is de iOS-audiosessie soms nog niet klaar: de eerste poging faalt,
      // een tweede lukt wel (3/11, build 21). Daarom één keer zelf opnieuw proberen vóór we een melding tonen.
      recordingActive.current = false;
      await new Promise((r) => setTimeout(r, 600));
      try {
        await startRecording(opts);
      } catch (e: any) {
        recordingActive.current = false;
        if (timer.current) { clearInterval(timer.current); timer.current = null; }
        setPhase('idle');
        Alert.alert('Opname starten mislukt', e?.message || String(e));
      }
    }
  }, []);

  const startRecording = async (opts?: { fromDeepLink?: boolean; resume?: boolean }) => {
    if (!consentRef.current) {
      Alert.alert('Eerst toestemming', 'Zet bij Instellingen "Ik informeer mijn gesprekspartners" aan om te kunnen opnemen.');
      return;
    }
    const resuming = !!opts?.resume && !!groupRef.current;
    const org = resuming ? groupRef.current!.orgId : clientIdRef.current;
    if (!org) { Alert.alert('Kies een klant', 'Kies bovenaan voor welke klant je opneemt.'); return; }
    const perm = await AudioModule.requestRecordingPermissionsAsync();
    if (!perm.granted) { Alert.alert('Microfoon vereist', 'Geef toegang tot de microfoon om op te nemen.'); return; }
    // Achtergrondopname vereist een eigen runtime-vlag naast de native configuratie
    // (expo-audio enableBackgroundRecording). Zonder deze vlag pauzeert Expo de
    // recorder op iOS zodra de app naar de achtergrond gaat, ook als
    // shouldPlayInBackground aanstaat. Android gebruikt de microfoon-service.
    await setAudioModeAsync({
      allowsRecording: true,
      allowsBackgroundRecording: true,
      playsInSilentMode: true,
      shouldPlayInBackground: Platform.OS === 'ios',
    });
    // Altijd MET opties voorbereiden: dan maakt expo-audio een NIEUW bestand aan.
    // Zonder opties hergebruikt iOS dezelfde AVAudioRecorder (zelfde bestandspad)
    // en zou een nog niet verstuurd vorig segment overschreven worden.
    await recorder.prepareToRecordAsync(SPEECH_PRESET);
    recorder.record();
    recordingActive.current = true;
    interruptedRef.current = false;
    restoredRef.current = false;
    segStartRef.current = Date.now();
    resetPause();
    if (!resuming) {
      // nieuwe opname → nieuwe groep in de wachtrij
      const meta: GroupMeta = {
        localId: newLocalId(), orgId: org, recType: recTypeRef.current,
        title: (titleRef.current || '').trim() || null, startedAt: new Date().toISOString(),
      };
      groupRef.current = meta; groupDurRef.current = 0;
      await setCurrentGroupId(meta.localId);
    }
    // Houd de timer zichtbaar zolang de gebruiker het scherm niet vergrendelt.
    // Bij handmatig vergrendelen blijft de achtergrondopname actief.
    activateKeepAwakeAsync().catch(() => {});
    setSeconds(groupDurRef.current); setPhase('recording'); setMessage('');
    if (timer.current) clearInterval(timer.current);
    timer.current = setInterval(() => { if (!pausedRef.current) setSeconds((s) => s + 1); tickRef.current(); }, 1000);
  };

  // ── Deep link: salesupcapture://record → meteen opnemen ──────────────────
  const handleUrl = useCallback((url: string | null | undefined) => {
    if (url && /record/i.test(url)) {
      // korte vertraging zodat ctx/instellingen geladen zijn
      setTimeout(() => start({ fromDeepLink: true }), 350);
    }
  }, [start]);
  useEffect(() => {
    Linking.getInitialURL().then(handleUrl);
    const sub = Linking.addEventListener('url', (e) => handleUrl(e.url));
    return () => sub.remove();
  }, [handleUrl]);

  // Hervat na een onderbreking: start een nieuw segment in dezelfde groep.
  const resume = useCallback(() => {
    interruptedRef.current = false;
    start({ resume: true }); // zelfde groep (groupRef blijft) → nieuw segment
  }, [start]);

  // App weer op de voorgrond: wachtrij verwerken, en automatisch hervatten na een
  // onderbreking (bv. een oproep) zolang consent nog gezet is — NIET voor een
  // opname die na een herstart werd teruggezet (daar beslist de gebruiker zelf).
  // Naar de achtergrond met mislukte uploads → één lokale melding.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => {
      if (st === 'active') {
        runQueue();
        if (interruptedRef.current && !restoredRef.current && !recordingActive.current
            && consentRef.current && groupRef.current) {
          resume();
        }
      } else if (st === 'background') {
        maybeNotify(null, false);
      }
    });
    return () => sub.remove();
  }, [resume]);

  async function stopAndUpload() {
    if (!recordingActive.current) return;
    if (rotatingRef.current) await rotatingRef.current.catch(() => {}); // lopende rotatie eerst afwerken
    if (!recordingActive.current) return; // rotatie mislukte → onderbroken-scherm staat al
    Promise.resolve(deactivateKeepAwake()).catch(() => {});
    if (timer.current) clearInterval(timer.current);
    setPhase('uploading');
    const meta = groupRef.current;
    try {
      const dur = segDur();
      await recorder.stop();
      const uri = recorder.uri ?? '';
      recordingActive.current = false;
      resetPause();
      if (uri && dur >= 1) await finishSegment(uri, dur, true);
      else if (meta) { await finalizeGroup(meta.localId); groupRef.current = null; groupDurRef.current = 0; await setCurrentGroupId(null); }
      const queued = meta ? (await getQueue()).some((g) => g.localId === meta.localId) : false;
      if (!queued) throw new Error('Geen opnamebestand gevonden.');
      setTitle('');
      setPhase('done'); setMessage('Opname bewaard op dit toestel en wordt nu verstuurd…');
      runQueue().then(async () => {
        if (phaseRef.current !== 'done' && phaseRef.current !== 'failed') return; // intussen nieuwe opname
        const still = (await getQueue()).find((g) => g.localId === meta!.localId);
        if (!still) { setPhase('done'); setMessage('Opname verstuurd. Het verslag volgt per mail.'); }
        else {
          setPhase('failed');
          setMessage(`Versturen nog niet gelukt${still.lastError ? `: ${still.lastError}` : ''}. De opname is veilig bewaard op dit toestel en wordt automatisch opnieuw verstuurd.`);
        }
      });
    } catch (e: any) {
      recordingActive.current = false;
      setPhase('failed'); setMessage(`Opname stoppen mislukt: ${e.message}`);
    }
  }

  // Systeem-interruptie (telefoonoproep, media-daemon-reset): iOS breekt de
  // opnamesessie af en de recorder wordt ongeldig. We finaliseren het reeds
  // opgenomen deel en zetten het duurzaam in de wachtrij (niet afsluiten: na
  // Hervatten volgt een nieuw segment in dezelfde opname).
  async function handleInterruption(status: any) {
    if (!recordingActive.current || rotatingRef.current) return;
    recordingActive.current = false;
    interruptedRef.current = true; // klaar om te hervatten (automatisch of via de knop)
    if (timer.current) clearInterval(timer.current);
    const dur = segDur();
    resetPause();
    setPhase('uploading');
    setMessage('Opname onderbroken (bv. door een oproep). Het opgenomen deel wordt bewaard.');
    try {
      let uri = status?.url ?? '';
      if (!uri) { try { await recorder.stop(); } catch { /* recorder al ongeldig */ } uri = recorder.uri ?? ''; }
      if (!uri || dur < 1) {
        // Nog niets opgenomen: niets te bewaren, maar wel meteen kunnen hervatten.
        setPhase('interrupted');
        setMessage('Opname onderbroken (bv. een oproep) vóór er iets werd opgenomen. Tik op Hervatten om verder op te nemen.');
        return;
      }
      await finishSegment(uri, dur, false); // segment bewaren, opname NIET afsluiten
      runQueue();
      setPhase('interrupted');
      setMessage('Opname onderbroken (bv. een oproep). Het opgenomen deel is veilig bewaard en wordt verstuurd. Tik op Hervatten om verder op te nemen.');
    } catch (e: any) {
      setPhase('interrupted');
      setMessage(`Opname onderbroken; het opgenomen deel kon niet bewaard worden (${e.message}). Tik op Hervatten om verder op te nemen.`);
    }
  }

  // Automatische segment-rotatie (zie ROTATION_ENABLED/SEGMENT_MINUTES): huidig
  // deel stoppen, meteen een nieuw deel starten, afgewerkt deel op de achtergrond
  // in de wachtrij. Mislukt het starten van het nieuwe deel, dan gedragen we ons
  // als bij een onderbreking (deel bewaard, Hervatten mogelijk).
  function rotateSegment() {
    if (rotatingRef.current || !recordingActive.current) return;
    const p = (async () => {
      const dur = segDur();
      let uri = '';
      try {
        await recorder.stop();
        uri = recorder.uri ?? ''; // lezen VÓÓR prepare: die maakt een nieuw bestand aan
        await recorder.prepareToRecordAsync(SPEECH_PRESET);
        recorder.record();
        segStartRef.current = Date.now();
        pausedMsRef.current = 0;
      } catch (e: any) {
        recordingActive.current = false;
        interruptedRef.current = true;
        if (timer.current) clearInterval(timer.current);
        setPhase('interrupted');
        setMessage(`De opname wordt automatisch in delen opgeslagen, maar het volgende deel kon niet starten (${e?.message ?? e}). Het opgenomen deel is bewaard. Tik op Hervatten om verder op te nemen.`);
      }
      if (uri && dur >= 1) {
        try { await finishSegment(uri, dur, false); } catch { /* bestand blijft staan → orphan recovery */ }
        runQueue();
      }
    })();
    rotatingRef.current = p;
    p.finally(() => { if (rotatingRef.current === p) rotatingRef.current = null; });
  }

  // Houd de listeners bij de actuele closure.
  useEffect(() => {
    onStatusRef.current = (status: any) => {
      if (!recordingActive.current || status?.isFinished) return;
      if (status?.mediaServicesDidReset || status?.hasError) handleInterruption(status);
    };
    tickRef.current = () => {
      if (!ROTATION_ENABLED || !recordingActive.current || rotatingRef.current || pausedRef.current) return;
      if (Date.now() - segStartRef.current < SEGMENT_MINUTES * 60_000) return;
      if (AppState.currentState !== 'active') return; // niet op de achtergrond; volgende kans
      rotateSegment();
    };
  });

  // Pauze door de gebruiker: de recorder pauzeert, het segment blijft open.
  function togglePause() {
    if (!recordingActive.current || rotatingRef.current) return;
    try {
      if (!pausedRef.current) {
        recorder.pause();
        pausedRef.current = true; pauseStartRef.current = Date.now(); setPaused(true);
      } else {
        recorder.record();
        pausedMsRef.current += Date.now() - pauseStartRef.current;
        pausedRef.current = false; setPaused(false);
      }
    } catch (e: any) { Alert.alert('Pauze', e?.message ?? String(e)); }
  }

  // Onderbroken opname afsluiten zonder te hervatten → één verslag van de delen.
  async function finishInterrupted() {
    interruptedRef.current = false;
    restoredRef.current = false;
    Promise.resolve(deactivateKeepAwake()).catch(() => {});
    const meta = groupRef.current;
    groupRef.current = null; groupDurRef.current = 0;
    await setCurrentGroupId(null);
    setTitle('');
    if (!meta) { setPhase('idle'); setMessage(''); return; }
    await finalizeGroup(meta.localId);
    const queued = (await getQueue()).some((g) => g.localId === meta.localId);
    if (!queued) { setPhase('done'); setMessage('Opname afgerond. Er werd niets opgenomen.'); return; }
    setPhase('done'); setMessage('Opname afgerond en wordt verstuurd. Het verslag volgt per mail.');
    runQueue();
  }

  function confirmRemoveGroup(g: QueueGroup) {
    Alert.alert('Uit de wachtrij verwijderen?', 'Het audiobestand van deze opname staat niet meer op dit toestel en kan niet meer verstuurd worden.', [
      { text: 'Annuleren', style: 'cancel' },
      { text: 'Verwijderen', style: 'destructive', onPress: () => { removeGroup(g.localId, true).catch(() => {}); } },
    ]);
  }

  // ── Meetings (server) en eerstvolgende agenda-afspraak ───────────────────
  const [meetings, setMeetings] = useState<MeetingRow[]>([]);
  const [meetingsBusy, setMeetingsBusy] = useState(false);
  const [nextUp, setNextUp] = useState<{ title: string | null; started_at: string; recording_type: string } | null>(null);
  const [pickClient, setPickClient] = useState(false);
  const [showTitle, setShowTitle] = useState(false);

  const loadMeetings = useCallback(async () => {
    setMeetingsBusy(true);
    const soon = new Date(Date.now() + 15 * 60_000).toISOString();
    const { data } = await supabase.from('recordings')
      .select('id,title,recording_type,started_at,duration_seconds,status')
      .neq('status', 'cancelled').lte('started_at', soon)
      .order('started_at', { ascending: false }).limit(50);
    setMeetings((data as MeetingRow[]) ?? []);
    setMeetingsBusy(false);
  }, []);
  const loadNextUp = useCallback(async () => {
    const { data } = await supabase.from('recordings')
      .select('title,started_at,recording_type')
      .eq('status', 'pending_upload').gt('started_at', new Date().toISOString())
      .order('started_at', { ascending: true }).limit(1);
    const n = data?.[0];
    setNextUp(n && new Date(n.started_at).toDateString() === new Date().toDateString() ? n : null);
  }, []);
  useEffect(() => { if (ctx) { loadNextUp(); loadMeetings(); } }, [ctx, loadNextUp, loadMeetings]);
  useEffect(() => { if (tab === 'meetings') loadMeetings(); if (tab === 'record') loadNextUp(); }, [tab, loadMeetings, loadNextUp]);
  useEffect(() => { if (!qState.busy && phase === 'done') loadMeetings(); }, [qState.busy, phase, loadMeetings]);

  const mm = String(Math.floor(seconds / 60)).padStart(2, '0');
  const ss = String(seconds % 60).padStart(2, '0');

  // Wachtrij voor de UI: de lopende (nog niet afgesloten) opname telt niet mee.
  const pending = queue.filter((g) => !(g.localId === groupRef.current?.localId && !g.finalized));
  const currentQueued = queue.find((g) => g.localId === groupRef.current?.localId) ?? null;
  const lastError = pending.find((g) => g.lastError)?.lastError ?? null;
  const prog = qState.progress;
  const progPct = prog && prog.total > 0 ? Math.round((prog.sent / prog.total) * 100) : null;

  const email = session.user.email ?? '';
  const name = (session.user.user_metadata as any)?.full_name || email.split('@')[0] || '';
  const initials = name.replace(/[._-]+/g, ' ').trim().split(/\s+/).slice(0, 2).map((w: string) => w[0] || '').join('').toUpperCase() || 'U';
  const clientName = ctx?.orgs.find((o) => o.id === clientId)?.name ?? '';

  if (ctxError) return (
    <View style={[styles.center, { backgroundColor: C.surface }]}>
      <StatusBar style="dark" />
      <Logo height={34} />
      <Text style={styles.error}>{ctxError}</Text>
      <Pressable style={styles.linkBtn} onPress={() => supabase.auth.signOut()}><Text style={styles.link}>Uitloggen</Text></Pressable>
    </View>
  );
  if (!ctx) return <View style={[styles.center, { backgroundColor: C.surface }]}><StatusBar style="dark" /><ActivityIndicator color={C.orange} size="large" /></View>;

  // ── Opnamescherm ─────────────────────────────────────────────────────────
  if (phase === 'recording') return (
    <View style={styles.navyScreen}>
      <StatusBar style="light" />
      <Lines />
      <View style={styles.recWrap}>
        <View style={{ alignItems: 'center' }}>
          <View style={[styles.livePill, paused && styles.livePillPaused]}>
            <View style={[styles.liveDot, paused && { backgroundColor: C.navy }]} />
            <Text style={[styles.liveText, paused && { color: C.navy }]}>{paused ? 'GEPAUZEERD' : 'OPNAME LOOPT'}</Text>
          </View>
          <Text style={styles.timer}>{mm}:{ss}</Text>
          <Text style={styles.recSub}>
            {[(title || '').trim() || TYPE_LABELS[recType], ctx.orgs.length > 1 ? clientName : ''].filter(Boolean).join(' · ')}
          </Text>
          <Wave running={!paused} />
        </View>
        <View>
          <Pressable style={styles.btnWhite} onPress={togglePause}>
            <Feather name={paused ? 'play' : 'pause'} size={16} color={C.navy} />
            <Text style={styles.btnWhiteText}>{paused ? 'Hervat' : 'Pauze'}</Text>
          </Pressable>
          <Pressable style={[styles.btnRed, { marginTop: 12 }]} onPress={stopAndUpload}>
            <Feather name="square" size={15} color="#fff" />
            <Text style={styles.btnText}>Klaar, stoppen</Text>
          </Pressable>
          <Text style={styles.recNote}>Opname loopt, ook als je het scherm vergrendelt.</Text>
        </View>
      </View>
    </View>
  );

  // ── Banner: onderbroken opname (bv. na een oproep) ───────────────────────
  const interruptedBanner = phase === 'interrupted' ? (
    <View style={styles.alertCard}>
      <View style={{ flexDirection: 'row', gap: 10 }}>
        <Feather name="alert-triangle" size={18} color="#9A5B00" style={{ marginTop: 1 }} />
        <View style={{ flex: 1 }}>
          <Text style={styles.alertTitle}>Opname onderbroken</Text>
          <Text style={styles.alertText}>{message || 'De opname werd onderbroken (bv. een oproep). Het opgenomen deel is bewaard.'}</Text>
          {currentQueued?.lastError ? (
            <Text style={[styles.alertText, { marginTop: 6 }]}>Het opgenomen deel is nog niet verstuurd. Het staat veilig op dit toestel en we proberen het automatisch opnieuw.</Text>
          ) : null}
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 16, marginTop: 12 }}>
            <Pressable style={styles.btnOrangeSm} onPress={resume}>
              <Feather name="play" size={14} color="#fff" />
              <Text style={styles.btnSmText}>Hervat opname</Text>
            </Pressable>
            <Pressable onPress={finishInterrupted}><Text style={styles.linkStrong}>Klaar, stoppen</Text></Pressable>
          </View>
        </View>
      </View>
    </View>
  ) : null;

  const header = (titleText?: string) => (
    <View style={styles.header}>
      <View style={styles.headerRow}>
        <Logo height={30} />
        <Pressable style={styles.avatar} onPress={() => setTab('settings')} accessibilityLabel="Instellingen">
          <Text style={styles.avatarText}>{initials}</Text>
        </Pressable>
      </View>
      {titleText ? <Text style={styles.h1}>{titleText}</Text> : null}
    </View>
  );

  const canRecord = standingConsent && !!clientId;
  const nextTime = nextUp ? new Date(nextUp.started_at).toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit' }) : '';

  // ── Tab: Opnemen ─────────────────────────────────────────────────────────
  const recordTab = (
    <ScrollView contentContainerStyle={styles.tabBody} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
      {header()}
      {interruptedBanner}

      {phase !== 'interrupted' && (
        <>
          <Text style={styles.label}>KLANT</Text>
          <Pressable style={styles.select} disabled={ctx.orgs.length < 2} onPress={() => setPickClient((v) => !v)}>
            <Text style={[styles.selectText, !clientName && { color: C.muted }]} numberOfLines={1}>{clientName || 'Kies een klant'}</Text>
            {ctx.orgs.length > 1 && <Feather name="chevron-down" size={18} color={C.muted} />}
          </Pressable>
          {pickClient && (
            <View style={styles.pickList}>
              {ctx.orgs.map((c) => (
                <Pressable key={c.id} style={styles.pickItem} onPress={() => { setClientId(c.id); setPickClient(false); AsyncStorage.setItem('lastClientId', c.id).catch(() => {}); }}>
                  <Text style={[styles.pickText, clientId === c.id && { fontFamily: F.s, color: C.navy }]}>{c.name}</Text>
                  {clientId === c.id && <Feather name="check" size={16} color={C.navy} />}
                </Pressable>
              ))}
            </View>
          )}

          {/* Capture neemt fysieke gesprekken en videocalls op; telefoon loopt via het belplatform (Call Quality). */}
          <View style={styles.segment}>
            {(['in_person', 'video_meeting'] as RecordingType[]).map((t) => (
              <Pressable key={t} style={[styles.segItem, recType === t && styles.segItemOn]} onPress={() => setRecType(t)}>
                <Text style={[styles.segText, recType === t && styles.segTextOn]}>{t === 'in_person' ? 'Fysiek' : 'Video'}</Text>
              </Pressable>
            ))}
          </View>

          <View style={{ alignItems: 'center', marginTop: 26 }}>
            <View style={styles.halo2}>
              <View style={styles.halo1}>
                <Pressable
                  accessibilityLabel="Opname starten"
                  style={({ pressed }) => [styles.micBtn, !canRecord && { opacity: 0.55 }, pressed && { transform: [{ scale: 0.96 }] }]}
                  onPress={() => (phase === 'uploading' ? null : start())}>
                  {phase === 'uploading'
                    ? <ActivityIndicator color="#fff" size="large" />
                    : <Feather name="mic" size={52} color="#fff" />}
                </Pressable>
              </View>
            </View>
            <Text style={styles.micTitle}>Opname starten</Text>
            <Text style={styles.micCaption}>
              {!standingConsent ? 'Zet eerst de toestemming aan bij Instellingen.'
                : !clientId ? 'Kies eerst een klant.'
                : quickStart ? 'Snelstart aan: één gebaar start meteen.'
                : 'Tik om op te nemen.'}
            </Text>
            {showTitle ? (
              <TextInput style={[styles.input, { marginTop: 14, alignSelf: 'stretch' }]} placeholder="Titel (optioneel), bv. schatting appartement"
                placeholderTextColor="#A6AEBD" value={title} onChangeText={setTitle} />
            ) : (
              <Pressable onPress={() => setShowTitle(true)} style={{ marginTop: 10 }}>
                <Text style={styles.linkStrong}>+ Titel toevoegen</Text>
              </Pressable>
            )}
          </View>

          {nextUp && (
            <View style={styles.nextCard}>
              <View style={styles.nextIco}><Feather name="calendar" size={17} color={C.navy} /></View>
              <View style={{ flex: 1 }}>
                <Text style={styles.nextTitle} numberOfLines={1}>{nextTime} {nextUp.title || 'Meeting'}</Text>
                <Text style={styles.nextSub}>{nextUp.recording_type === 'video_meeting' ? 'De bot neemt deze meeting automatisch op' : 'Je krijgt 5 minuten vooraf een herinnering'}</Text>
              </View>
            </View>
          )}

          {pending.length > 0 && (
            <Pressable style={styles.queuePill} onPress={() => setTab('meetings')}>
              <Feather name="upload-cloud" size={15} color={C.orange} />
              <Text style={styles.queuePillText}>
                {pending.length === 1 ? '1 opname wordt verstuurd' : `${pending.length} opnames worden verstuurd`}{progPct !== null ? ` · ${progPct}%` : ''}
              </Text>
            </Pressable>
          )}
        </>
      )}

      {message && phase !== 'interrupted' ? <Text style={phase === 'failed' ? styles.error : styles.success}>{message}</Text> : null}
    </ScrollView>
  );

  // ── Tab: Meetings ────────────────────────────────────────────────────────
  const meetingsTab = (
    <ScrollView contentContainerStyle={styles.tabBody} showsVerticalScrollIndicator={false}
      refreshControl={<RefreshControl refreshing={meetingsBusy} onRefresh={() => { loadMeetings(); runQueue(); }} tintColor={C.navy} />}>
      {header('Meetings')}
      {interruptedBanner}

      {pending.length > 0 && (
        <View style={styles.card}>
          <View style={{ flexDirection: 'row', gap: 12, alignItems: 'center' }}>
            <View style={[styles.ico, { backgroundColor: C.orangeSoft }]}><Feather name="upload-cloud" size={17} color={C.orange} /></View>
            <View style={{ flex: 1 }}>
              <Text style={styles.rowTitle}>{pending.length === 1 ? 'Wordt verstuurd' : `${pending.length} opnames worden verstuurd`}</Text>
              <Text style={styles.rowSub} numberOfLines={1}>
                {pending[0].title || TYPE_LABELS[pending[0].recType]}{progPct !== null ? ` · ${progPct}%` : ''}
              </Text>
            </View>
          </View>
          <View style={styles.progress}><View style={[styles.progressFill, { width: `${progPct ?? (qState.busy ? 8 : 0)}%` }]} /></View>
          {!qState.busy && lastError ? <Text style={styles.queueErr}>Laatste fout: {lastError}</Text> : null}
          {pending.filter((g) => g.missingFile).map((g) => (
            <View key={g.localId} style={{ marginTop: 10 }}>
              <Text style={styles.rowSub}>Opname van {fmtDate(g.startedAt)}: het audiobestand staat niet meer op dit toestel.</Text>
              <Pressable onPress={() => confirmRemoveGroup(g)}><Text style={styles.linkStrong}>Verwijder uit wachtrij</Text></Pressable>
            </View>
          ))}
          <Text style={styles.hint}>Houd de app open met een goede wifi- of 4G/5G-verbinding tot het versturen klaar is.</Text>
          {!qState.busy && (
            <Pressable style={[styles.btnNavySm, { alignSelf: 'flex-start', marginTop: 10 }]} onPress={() => { runQueue(); }}>
              <Text style={styles.btnSmText}>Nu versturen</Text>
            </Pressable>
          )}
        </View>
      )}

      {orphans.map((o) => (
        <View key={o.uri} style={[styles.card, { borderColor: C.orangeLine, backgroundColor: C.orangeSoft }]}>
          <Text style={styles.rowTitle}>Onverstuurde opname gevonden</Text>
          <Text style={[styles.rowSub, { marginTop: 4 }]}>
            {o.match
              ? `Opname van ${fmtDate(o.match.started_at)}${o.match.title ? ` („${o.match.title}”)` : ''} · ca. ${Math.max(1, Math.round(o.estDuration / 60))} min · ${fmtMb(o.size)} MB`
              : `Opgeslagen op ${fmtDate(o.modifiedAt)} · ca. ${Math.max(1, Math.round(o.estDuration / 60))} min · ${fmtMb(o.size)} MB`}
          </Text>
          <Text style={styles.hint}>
            {o.match
              ? 'Deze opname is nooit bij ons aangekomen. Versturen of verwijderen?'
              : 'Niet gekoppeld aan een bekende opname, mogelijk al eerder verstuurd. Versturen of verwijderen?'}
          </Text>
          <View style={{ flexDirection: 'row', gap: 10, marginTop: 10 }}>
            <Pressable style={[styles.btnOrangeSm, { flex: 1 }]} onPress={() => sendOrphan(o)}><Text style={styles.btnSmText}>Versturen</Text></Pressable>
            <Pressable style={[styles.btnOutlineSm, { flex: 1 }]} onPress={() => deleteOrphan(o)}><Text style={styles.btnOutlineText}>Verwijderen</Text></Pressable>
          </View>
        </View>
      ))}

      {meetings.length === 0 && !meetingsBusy ? (
        <Text style={[styles.hint, { textAlign: 'center', marginTop: 30 }]}>Nog geen meetings. Zodra een opname verwerkt is, verschijnt ze hier.</Text>
      ) : meetings.map((m) => {
        const st = m.status === 'transcribed' ? { t: 'Klaar', bg: C.greenTint, c: C.green }
          : m.status === 'error' ? { t: 'Fout', bg: C.redTint, c: C.red }
          : m.status === 'pending_upload' ? { t: 'Gepland', bg: C.blueTint, c: C.navy }
          : { t: 'Bezig', bg: C.orangeSoft, c: '#C25E00' };
        const icon = m.recording_type === 'in_person' ? 'map-pin' : m.recording_type === 'phone' ? 'phone' : 'video';
        return (
          <View key={m.id} style={styles.meetRow}>
            <View style={[styles.ico, m.recording_type === 'in_person' ? { backgroundColor: C.orangeSoft } : { backgroundColor: C.blueTint }]}>
              <Feather name={icon as any} size={16} color={m.recording_type === 'in_person' ? C.orange : C.navy} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.rowTitle} numberOfLines={2}>{m.title || TYPE_LABELS[m.recording_type as RecordingType] || 'Meeting'}</Text>
              <Text style={styles.rowSub}>{fmtShort(m.started_at)}{m.duration_seconds ? ` · ${Math.max(1, Math.round(m.duration_seconds / 60))} min` : ''}</Text>
            </View>
            <View style={[styles.statusPill, { backgroundColor: st.bg }]}><Text style={[styles.statusText, { color: st.c }]}>{st.t}</Text></View>
          </View>
        );
      })}
      <Text style={[styles.hint, { textAlign: 'center', marginTop: 18 }]}>Samenvatting en actiepunten krijg je per mail en vind je op het webportaal.</Text>
    </ScrollView>
  );

  // ── Tab: Instellingen ────────────────────────────────────────────────────
  const settingsTab = (
    <ScrollView contentContainerStyle={styles.tabBody} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
      {header('Instellingen')}

      <View style={styles.card}>
        <View style={styles.row}>
          <Text style={styles.rowText}>Ik informeer mijn gesprekspartners dat ik opneem (kwaliteit en training).</Text>
          <Switch value={standingConsent} onValueChange={(v) => { setStandingConsent(v); persist('standingConsent', v); }}
            trackColor={{ true: C.navy, false: '#C9D1DF' }} thumbColor="#fff" />
        </View>
        <View style={styles.divider} />
        <View style={styles.row}>
          <Text style={styles.rowText}>Snelstart: één gebaar start meteen een opname.</Text>
          <Switch value={quickStart} onValueChange={(v) => { setQuickStart(v); persist('quickStart', v); }}
            trackColor={{ true: C.navy, false: '#C9D1DF' }} thumbColor="#fff" />
        </View>
        {quickStart && (
          <Text style={styles.help}>
            Koppel in iOS bij Instellingen, Toegankelijkheid, Aanraken, Tik op achterkant (of de Action Button of Siri) een Opdracht "Open URL" met{'\n'}
            <Text style={{ color: C.ink, fontFamily: F.s }}>salesupcapture://record</Text>{'\n'}
            Dubbeltik dan op de achterkant van je telefoon: de app opent en neemt meteen op.
          </Text>
        )}
      </View>

      <Text style={styles.label}>VIDEOCALLS</Text>
      <View style={styles.card}>
        <Pressable style={styles.btnOutline} onPress={async () => {
          try {
            const { data } = await supabase.auth.getSession();
            const token = data.session?.access_token ?? session.access_token;
            const res = await fetch(`${SUPABASE_URL}/functions/v1/calendar-oauth`, {
              method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
              body: JSON.stringify({ action: 'auth_url' }),
            });
            const json = await res.json();
            if (!res.ok || json.ok === false) throw new Error(json.error || `Fout (${res.status})`);
            await Linking.openURL(json.url);
          } catch (e: any) { Alert.alert('Agenda verbinden', e.message); }
        }}>
          <Feather name="calendar" size={16} color={C.navy} />
          <Text style={styles.btnOutlineText}>Agenda verbinden (Google of Microsoft)</Text>
        </Pressable>
        <Text style={[styles.label, { marginTop: 16 }]}>STUUR DE BOT NAAR EEN MEETING-LINK</Text>
        <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
          <TextInput style={[styles.input, { flex: 1, marginBottom: 0 }]} placeholder="https://teams.microsoft.com/…" placeholderTextColor="#A6AEBD"
            autoCapitalize="none" value={botUrl} onChangeText={setBotUrl} />
          <Pressable style={[styles.roundBtn, (botBusy || !botUrl.startsWith('http')) && styles.disabled]}
            disabled={botBusy || !botUrl.startsWith('http')} accessibilityLabel="Bot sturen"
            onPress={async () => {
              setBotBusy(true);
              try {
                const { data } = await supabase.auth.getSession();
                await ingest('bot_start', { meeting_url: botUrl.trim(), org_id: clientId || (ctx.orgs[0] && ctx.orgs[0].id), title: title || null },
                  data.session?.access_token ?? session.access_token);
                setBotUrl('');
                Alert.alert('Bot onderweg', 'Laat de bot "salesUp Capture" toe in de meeting. Het verslag volgt per mail.');
              } catch (e: any) { Alert.alert('Bot sturen mislukt', e.message); }
              finally { setBotBusy(false); }
            }}>
            {botBusy ? <ActivityIndicator color="#fff" /> : <Feather name="send" size={16} color="#fff" />}
          </Pressable>
        </View>
      </View>

      <Text style={styles.label}>ACCOUNT</Text>
      <View style={styles.card}>
        <Text style={styles.rowTitle}>{name}</Text>
        <Text style={styles.rowSub}>{email}</Text>
        <Pressable style={[styles.btnOutline, { marginTop: 14 }]} onPress={() => supabase.auth.signOut()}>
          <Feather name="log-out" size={16} color={C.navy} />
          <Text style={styles.btnOutlineText}>Uitloggen</Text>
        </Pressable>
      </View>
    </ScrollView>
  );

  const TABS: { key: typeof tab; label: string; icon: any }[] = [
    { key: 'record', label: 'Opnemen', icon: 'mic' },
    { key: 'meetings', label: 'Meetings', icon: 'list' },
    { key: 'settings', label: 'Instellingen', icon: 'sliders' },
  ];
  return (
    <View style={{ flex: 1, backgroundColor: C.surface }}>
      <StatusBar style="dark" />
      <View style={{ flex: 1 }}>{tab === 'record' ? recordTab : tab === 'meetings' ? meetingsTab : settingsTab}</View>
      <View style={styles.tabBar}>
        {TABS.map((t) => (
          <Pressable key={t.key} style={styles.tabItem} onPress={() => setTab(t.key)}>
            <Feather name={t.icon} size={20} color={tab === t.key ? C.orange : '#9AA3B2'} />
            <Text style={[styles.tabText, tab === t.key && { color: C.orange, fontFamily: F.s }]}>{t.label}</Text>
            {t.key === 'meetings' && (pending.length > 0 || phase === 'interrupted') ? <View style={styles.tabDot} /> : null}
          </Pressable>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: C.surface },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  navyScreen: { flex: 1, backgroundColor: C.navy, overflow: 'hidden' },

  // Login
  loginWrap: { flexGrow: 1, justifyContent: 'space-between', padding: 28, paddingTop: TOP + 40, paddingBottom: 44 },
  tb: { alignSelf: 'flex-start', paddingHorizontal: 12, paddingVertical: 8, transform: [{ rotate: '-2deg' }] },
  tbOrange: { backgroundColor: C.orange },
  tbWhite: { backgroundColor: '#fff', marginTop: 2, paddingRight: 34 },
  tbOrangeText: { color: '#fff', fontFamily: F.k, fontSize: 24, letterSpacing: 0.3 },
  tbWhiteText: { color: C.navy, fontFamily: F.k, fontSize: 24, lineHeight: 32, letterSpacing: 0.3 },
  loginSub: { color: '#fff', fontFamily: F.s, fontSize: 15, marginBottom: 12 },
  loginError: { color: '#FFC2BD', fontFamily: F.m, fontSize: 13, marginBottom: 12, lineHeight: 19 },
  loginInfo: { color: '#B9F0CF', fontFamily: F.m, fontSize: 13, marginBottom: 12 },
  darkField: { flexDirection: 'row', alignItems: 'center', backgroundColor: 'rgba(255,255,255,0.08)', borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.2)', borderRadius: 12, marginBottom: 12 },
  darkInput: { flex: 1, color: '#fff', fontFamily: F.r, fontSize: 15, paddingHorizontal: 10, paddingVertical: 13 },
  lightLinkBtn: { marginTop: 18, alignItems: 'center' },
  lightLink: { color: 'rgba(255,255,255,0.8)', fontFamily: F.r, fontSize: 13 },

  // Algemene knoppen
  btnOrange: { backgroundColor: C.orange, borderRadius: 999, paddingVertical: 15, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 8 },
  btnRed: { backgroundColor: C.red, borderRadius: 999, paddingVertical: 15, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 8 },
  btnWhite: { backgroundColor: '#fff', borderRadius: 999, paddingVertical: 15, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 8 },
  btnText: { color: '#fff', fontFamily: F.s, fontSize: 16 },
  btnWhiteText: { color: C.navy, fontFamily: F.s, fontSize: 16 },
  btnOrangeSm: { backgroundColor: C.orange, borderRadius: 999, paddingVertical: 9, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 6 },
  btnNavySm: { backgroundColor: C.navy, borderRadius: 999, paddingVertical: 9, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center' },
  btnSmText: { color: '#fff', fontFamily: F.s, fontSize: 13 },
  btnOutline: { borderWidth: 1, borderColor: C.line, borderRadius: 999, paddingVertical: 12, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 8 },
  btnOutlineSm: { borderWidth: 1, borderColor: C.line, backgroundColor: '#fff', borderRadius: 999, paddingVertical: 9, alignItems: 'center', justifyContent: 'center' },
  btnOutlineText: { color: C.navy, fontFamily: F.s, fontSize: 14 },
  roundBtn: { width: 44, height: 44, borderRadius: 22, backgroundColor: C.navy, alignItems: 'center', justifyContent: 'center' },
  disabled: { opacity: 0.45 },

  // Kop en tabs
  tabBody: { paddingHorizontal: 22, paddingBottom: 30 },
  header: { paddingTop: TOP, marginBottom: 6 },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  avatar: { width: 34, height: 34, borderRadius: 17, backgroundColor: C.navyDark, alignItems: 'center', justifyContent: 'center' },
  avatarText: { color: '#fff', fontFamily: F.s, fontSize: 12 },
  h1: { fontFamily: F.b, fontSize: 26, color: C.navy, marginTop: 20, marginBottom: 6 },
  tabBar: { flexDirection: 'row', borderTopWidth: 1, borderTopColor: C.line, backgroundColor: '#fff', paddingTop: 8, paddingBottom: Platform.OS === 'ios' ? 28 : 12 },
  tabItem: { flex: 1, alignItems: 'center', gap: 3 },
  tabText: { fontFamily: F.r, fontSize: 11, color: '#9AA3B2' },
  tabDot: { position: 'absolute', top: -1, right: '32%', width: 8, height: 8, borderRadius: 4, backgroundColor: C.orange },

  // Opnemen
  label: { fontFamily: F.s, fontSize: 11, letterSpacing: 1, color: C.muted, marginTop: 20, marginBottom: 8 },
  select: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderWidth: 1, borderColor: C.line, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 13 },
  selectText: { fontFamily: F.r, fontSize: 15, color: C.ink, flex: 1 },
  pickList: { borderWidth: 1, borderColor: C.line, borderRadius: 12, marginTop: 6, overflow: 'hidden' },
  pickItem: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 14, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: C.line },
  pickText: { fontFamily: F.r, fontSize: 14, color: C.ink },
  segment: { flexDirection: 'row', backgroundColor: C.surface, borderWidth: 1, borderColor: C.line, borderRadius: 999, padding: 3, marginTop: 12 },
  segItem: { flex: 1, paddingVertical: 9, borderRadius: 999, alignItems: 'center' },
  segItemOn: { backgroundColor: C.navy },
  segText: { color: C.muted, fontFamily: F.s, fontSize: 13 },
  segTextOn: { color: '#fff' },
  halo2: { width: 214, height: 214, borderRadius: 107, backgroundColor: 'rgba(239,125,0,0.08)', alignItems: 'center', justifyContent: 'center' },
  halo1: { width: 182, height: 182, borderRadius: 91, backgroundColor: 'rgba(239,125,0,0.16)', alignItems: 'center', justifyContent: 'center' },
  micBtn: { width: 150, height: 150, borderRadius: 75, backgroundColor: C.orange, alignItems: 'center', justifyContent: 'center',
    shadowColor: C.orange, shadowOpacity: 0.35, shadowRadius: 16, shadowOffset: { width: 0, height: 8 }, elevation: 6 },
  micTitle: { fontFamily: F.s, fontSize: 16, color: C.navy, marginTop: 14 },
  micCaption: { fontFamily: F.r, fontSize: 12.5, color: C.muted, marginTop: 2, textAlign: 'center' },
  nextCard: { flexDirection: 'row', gap: 12, alignItems: 'center', borderWidth: 1, borderColor: C.line, borderRadius: 14, padding: 14, marginTop: 22 },
  nextIco: { width: 36, height: 36, borderRadius: 10, backgroundColor: C.blueTint, alignItems: 'center', justifyContent: 'center' },
  nextTitle: { fontFamily: F.s, fontSize: 14, color: C.navyDark },
  nextSub: { fontFamily: F.r, fontSize: 12, color: C.muted, marginTop: 1 },
  queuePill: { flexDirection: 'row', gap: 8, alignItems: 'center', alignSelf: 'center', backgroundColor: C.orangeSoft, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8, marginTop: 16 },
  queuePillText: { fontFamily: F.m, fontSize: 12.5, color: '#9A5B00' },

  // Opnamescherm
  recWrap: { flex: 1, justifyContent: 'space-between', paddingHorizontal: 28, paddingTop: TOP + 40, paddingBottom: 44 },
  livePill: { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: '#FDECEC', borderRadius: 999, paddingHorizontal: 12, paddingVertical: 5 },
  livePillPaused: { backgroundColor: '#EEF2F8' },
  liveDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: C.red },
  liveText: { fontFamily: F.b, fontSize: 11, color: C.red, letterSpacing: 0.4 },
  timer: { color: '#fff', fontFamily: F.x, fontSize: 72, letterSpacing: -1, fontVariant: ['tabular-nums'], marginTop: 22 },
  recSub: { color: 'rgba(255,255,255,0.75)', fontFamily: F.r, fontSize: 14, textAlign: 'center', marginTop: 4, lineHeight: 20 },
  wave: { flexDirection: 'row', alignItems: 'center', gap: 4, height: 70, marginTop: 40 },
  waveBar: { width: 3, height: 64, borderRadius: 2, backgroundColor: '#fff' },
  recNote: { color: 'rgba(255,255,255,0.6)', fontFamily: F.r, fontSize: 12, textAlign: 'center', marginTop: 16 },

  // Kaarten en lijsten
  card: { backgroundColor: C.surface, borderRadius: 16, borderWidth: 1, borderColor: C.line, padding: 16, marginTop: 14 },
  alertCard: { backgroundColor: C.orangeSoft, borderRadius: 16, borderWidth: 1, borderColor: C.orangeLine, padding: 16, marginTop: 16 },
  alertTitle: { fontFamily: F.s, fontSize: 14, color: '#8A4A00' },
  alertText: { fontFamily: F.r, fontSize: 13, color: '#6B4A1F', lineHeight: 19, marginTop: 2 },
  ico: { width: 36, height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  rowTitle: { fontFamily: F.s, fontSize: 14, color: C.navyDark },
  rowSub: { fontFamily: F.r, fontSize: 12, color: C.muted, marginTop: 1 },
  meetRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 13, borderBottomWidth: 1, borderBottomColor: C.line },
  statusPill: { borderRadius: 999, paddingHorizontal: 9, paddingVertical: 3 },
  statusText: { fontFamily: F.s, fontSize: 11 },
  progress: { height: 6, borderRadius: 3, backgroundColor: C.line, overflow: 'hidden', marginTop: 12 },
  progressFill: { height: 6, backgroundColor: C.orange },
  queueErr: { color: C.red, fontFamily: F.r, fontSize: 12.5, lineHeight: 18, marginTop: 8 },
  hint: { color: C.muted, fontFamily: F.r, fontSize: 12, lineHeight: 17, marginTop: 8 },
  help: { color: C.muted, fontFamily: F.r, fontSize: 12, lineHeight: 18, marginTop: 12, backgroundColor: C.orangeSoft, padding: 12, borderRadius: 10 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  rowText: { color: C.ink, fontFamily: F.r, fontSize: 13.5, flex: 1, lineHeight: 19 },
  divider: { height: 1, backgroundColor: C.line, marginVertical: 14 },
  input: { backgroundColor: '#fff', borderWidth: 1, borderColor: C.line, borderRadius: 12, color: C.ink, fontFamily: F.r,
    paddingHorizontal: 14, paddingVertical: 12, marginBottom: 10, fontSize: 14 },

  error: { color: C.red, fontFamily: F.r, marginTop: 16, textAlign: 'center', lineHeight: 19 },
  success: { color: C.green, fontFamily: F.r, marginTop: 16, textAlign: 'center', lineHeight: 19 },
  linkBtn: { marginTop: 24, alignItems: 'center' },
  link: { color: C.muted, fontFamily: F.r, fontSize: 13, textDecorationLine: 'underline' },
  linkStrong: { color: C.navy, fontFamily: F.s, fontSize: 13 },
});
