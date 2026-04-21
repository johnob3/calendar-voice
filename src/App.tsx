import { useState, useEffect, useRef } from "react";
import { 
  Mic, 
  MicOff, 
  Calendar, 
  Plus, 
  LogOut, 
  Check, 
  X, 
  MapPin, 
  Users, 
  Clock,
  AlignLeft,
  Loader2,
  AlertCircle,
  ChevronDown,
  ChevronUp,
  Sun,
  Moon,
  RefreshCw,
  Volume2,
  Settings,
  Map as MapIcon,
  Navigation,
  CalendarDays,
  ExternalLink
} from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import { GoogleGenAI, GenerateContentResponse } from "@google/genai";
import { cn } from "@/src/lib/utils";

// Safe environment key holder
let SERVER_API_KEY = "";

const BAND_EMAILS = [
  "teodoratabletmarkovic@gmail.com",
  "kasumisrb@gmail.com",
  "milos.n.vojvodic@gmail.com",
  "nenad.stn@gmail.com",
  "stosic123456789@gmail.com",
  "predragpk@gmail.com",
  "yelenkomusic@gmail.com",
  "aleksandar.logistic@gmail.com",
  "milenkovic.mihailo184@gmail.com"
];

// Helper to resample AudioBuffer to 16kHz (AI standard)
async function resampleAudioBuffer(buffer: AudioBuffer, targetSampleRate: number): Promise<AudioBuffer> {
  const offlineCtx = new OfflineAudioContext(
    1, // Force mono
    buffer.duration * targetSampleRate,
    targetSampleRate
  );
  const source = offlineCtx.createBufferSource();
  source.buffer = buffer;
  source.connect(offlineCtx.destination);
  source.start();
  return await offlineCtx.startRendering();
}

// Helper to convert AudioBuffer to WAV blob
function audioBufferToWav(buffer: AudioBuffer): Blob {
  const numOfChan = buffer.numberOfChannels;
  const length = buffer.length * numOfChan * 2 + 44;
  const outBuffer = new ArrayBuffer(length);
  const view = new DataView(outBuffer);
  const channels = [];
  let i;
  let sample;
  let offset = 0;
  let pos = 0;

  // write WAVE header
  setUint32(0x46464952); // "RIFF"
  setUint32(length - 8); // file length - 8
  setUint32(0x45564157); // "WAVE"

  setUint32(0x20746d66); // "fmt " chunk
  setUint32(16); // length = 16
  setUint16(1); // PCM (uncompressed)
  setUint16(numOfChan);
  setUint32(buffer.sampleRate);
  setUint32(buffer.sampleRate * 2 * numOfChan); // avg. bytes/sec
  setUint16(numOfChan * 2); // block-align
  setUint16(16); // 16-bit (hardcoded)

  setUint32(0x61746164); // "data" - chunk
  setUint32(length - pos - 4); // chunk length

  // write interleaved data
  for (i = 0; i < buffer.numberOfChannels; i++) {
    channels.push(buffer.getChannelData(i));
  }

  while (pos < length) {
    for (i = 0; i < numOfChan; i++) {
      // interleave channels
      sample = Math.max(-1, Math.min(1, channels[i][offset])); // clamp
      sample = (sample < 0 ? sample * 0x8000 : sample * 0x7fff) | 0; // scale to 16-bit signed int
      view.setInt16(pos, sample, true); // write 16-bit sample
      pos += 2;
    }
    offset++; // next source sample
  }

  return new Blob([outBuffer], { type: "audio/wav" });

  function setUint16(data: number) {
    view.setUint16(pos, data, true);
    pos += 2;
  }

  function setUint32(data: number) {
    view.setUint32(pos, data, true);
    pos += 4;
  }
}

interface CalendarEvent {
  id?: string;
  summary: string;
  location?: string;
  description?: string;
  start: { dateTime: string; timeZone: string };
  end: { dateTime: string; timeZone: string };
  attendees?: { email: string }[];
}

export default function App() {
  const [tokens, setTokens] = useState<any>(() => {
    try {
      const saved = localStorage.getItem("google_calendar_tokens");
      if (!saved || saved === "undefined" || saved === "null") return null;
      const parsed = JSON.parse(saved);
      return (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) ? parsed : null;
    } catch (e) {
      console.error("Failed to parse tokens from localStorage", e);
      return null;
    }
  });
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(!!tokens);
  const [isRecording, setIsRecording] = useState(false);
  const isRecordingRef = useRef(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [processingStatus, setProcessingStatus] = useState<string>("");
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [extractedEvent, setExtractedEvent] = useState<CalendarEvent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [debugLogs, setDebugLogs] = useState<string[]>([]);
  const [showSettings, setShowSettings] = useState(false);
  const [manualKey, setManualKey] = useState(() => localStorage.getItem("manual_gemini_api_key") || "");
  const [customShortcuts, setCustomShortcuts] = useState<{name: string, email: string}[]>(() => {
    try {
      const saved = localStorage.getItem("custom_shortcuts");
      return saved ? JSON.parse(saved) : [];
    } catch (e) { return []; }
  });
  const [showLogs, setShowLogs] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [isDarkMode, setIsDarkMode] = useState(true);

  useEffect(() => {
    const root = window.document.documentElement;
    const body = window.document.body;
    if (isDarkMode) {
      root.classList.add("dark");
      body.classList.add("dark");
      try { localStorage.setItem("theme", "dark"); } catch (e) {}
    } else {
      root.classList.remove("dark");
      body.classList.remove("dark");
      try { localStorage.setItem("theme", "light"); } catch (e) {}
    }
  }, [isDarkMode]);

  // Handle diagnostic key combo
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && e.key === "D") {
        setShowDiagnostics(prev => !prev);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);
  
  const [agenda, setAgenda] = useState<any[]>([]);
  const [isAgendaLoading, setIsAgendaLoading] = useState(false);
  const [isTTSEnabled, setIsTTSEnabled] = useState(true);

  const speak = (text: string) => {
    if (!isTTSEnabled || !window.speechSynthesis) return;
    
    try {
      window.speechSynthesis.cancel();
      // Optional: window.speechSynthesis.resume() can help stuck states
      if (window.speechSynthesis.paused) window.speechSynthesis.resume();

      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = "sr-RS";
      
      const setVoice = () => {
        const voices = window.speechSynthesis.getVoices();
        // Priority: Serbian -> Croatian -> Bosnian
        const srVoice = voices.find(v => v.lang.includes("sr") || v.lang.includes("RS")) ||
                        voices.find(v => v.lang.includes("hr") || v.lang.includes("HR")) ||
                        voices.find(v => v.lang.includes("bs") || v.lang.includes("BA"));
        
        if (srVoice) utterance.voice = srVoice;
      };

      setVoice();
      // If voices are empty (some browsers load async), speak anyway with default
      window.speechSynthesis.speak(utterance);
      addLog(`TTS: ${text.substring(0, 20)}...`);
    } catch (e) {
      console.error("TTS Error:", e);
    }
  };

  const fetchAgenda = async () => {
    if (!tokens) return;
    setIsAgendaLoading(true);
    addLog("Osvežavam agendu...");
    try {
      // Use local time for better accuracy across timezones
      const now = new Date();
      // Fetch a wider range (3 days) to handle timezone shifts safely
      const startRange = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toISOString();
      const endRange = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 2).toISOString();
      
      const url = tokens 
        ? `/api/calendar/events?tokens=${encodeURIComponent(JSON.stringify(tokens))}&timeMin=${encodeURIComponent(startRange)}&timeMax=${encodeURIComponent(endRange)}`
        : `/api/calendar/events?timeMin=${encodeURIComponent(startRange)}&timeMax=${encodeURIComponent(endRange)}`;
        
      const res = await fetch(url, { 
        headers: { "x-google-tokens": JSON.stringify(tokens) },
        credentials: "include" 
      });

      if (res.ok) {
        const data = await res.json();
        
        // Filter strictly for today in local time
        const todayStr = now.toDateString();
        const filtered = (data || []).filter((event: any) => {
          const eventDate = new Date(event.start.dateTime || event.start.date);
          return eventDate.toDateString() === todayStr;
        });
        
        addLog(`Agenda osvežena: ${filtered.length} događaja danas (iz ${data.length} ukupno u opsegu)`);
        setAgenda(filtered);
      } else {
        addLog(`Agenda greška: ${res.status}`);
      }
    } catch (e) {
      addLog("Agenda fetch error");
      console.error("Agenda fetch error", e);
    } finally {
      setIsAgendaLoading(false);
    }
  };

  const [isServerHealthy, setIsServerHealthy] = useState<boolean | null>(null);
  const [serverApiKey, setServerApiKey] = useState("");

  const addLog = (msg: string) => {
    console.log(`[DEBUG] ${msg}`);
    setDebugLogs(prev => [...prev.slice(-49), `${new Date().toLocaleTimeString()}: ${msg}`]);
  };

  const checkServerHealth = async () => {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);
      
      const res = await fetch("/api/config", { 
        cache: "no-store",
        signal: controller.signal 
      });
      clearTimeout(timeoutId);
      
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const config = await res.json();
      setIsServerHealthy(true);
      if (config.apiKey) {
        setServerApiKey(config.apiKey);
        SERVER_API_KEY = config.apiKey;
      }
      return true;
    } catch (e: any) {
      setIsServerHealthy(false);
      addLog(`Veza: ${e.name === 'AbortError' ? 'Timeout' : e.message}`);
      return false;
    }
  };

  useEffect(() => {
    const currentKey = manualKey || serverApiKey || SERVER_API_KEY;
    const isKeyReady = currentKey.length > 10 && currentKey !== "undefined";
    addLog(`AI: ${isKeyReady ? "SPREMAN" : "PRIPREMA..."}`);
    
    // Initial health check
    const runInitialCheck = async () => {
      for (let i = 0; i < 3; i++) {
        addLog(`Pik - pokušaj ${i+1}`);
        const ok = await checkServerHealth();
        if (ok) return;
        await new Promise(r => setTimeout(r, 2000));
      }
      addLog("Greška: Nema odziva");
    };
    
    runInitialCheck();
    const healthInterval = setInterval(checkServerHealth, 60000);

    // Initial auth check
    checkAuthStatus();

    // Safety fallback
    const authTimeout = setTimeout(() => {
      addLog("Provera statusa...");
      const hasValidTokens = !!(tokens && Object.keys(tokens).length > 0);
      setIsAuthenticated(hasValidTokens);
    }, 2000);
    
    if (tokens) {
      fetchAgenda();
    }

    // Check for tokens in URL (mobile fallback)
    const currentUrl = new URL(window.location.href);
    const urlTokens = currentUrl.searchParams.get('tokens');
    if (urlTokens) {
      try {
        const parsed = JSON.parse(decodeURIComponent(urlTokens));
        addLog("Autentifikacija uspešna (mobilni URL)");
        setTokens(parsed);
        localStorage.setItem("google_calendar_tokens", JSON.stringify(parsed));
        setIsAuthenticated(true);
        window.history.replaceState({}, document.title, window.location.pathname);
      } catch (e) {
        addLog("Greška pri tumačenju URL tokena");
      }
    }

    const handleMessage = (event: MessageEvent) => {
      addLog(`Primljena poruka: ${event.data?.type}`);
      if (event.data?.type === 'OAUTH_AUTH_SUCCESS') {
        if (event.data.tokens) {
          addLog("Tokeni primljeni");
          setTokens(event.data.tokens);
          localStorage.setItem("google_calendar_tokens", JSON.stringify(event.data.tokens));
        }
        setIsAuthenticated(true);
        fetchEvents();
      }
    };
    window.addEventListener('message', handleMessage);
    
    // Ensure voices are loaded for speech synthesis
    const loadVoices = () => {
      if (window.speechSynthesis) window.speechSynthesis.getVoices();
    };
    window.speechSynthesis?.addEventListener('voiceschanged', loadVoices);
    loadVoices();

    return () => {
      window.removeEventListener('message', handleMessage);
      window.speechSynthesis?.removeEventListener('voiceschanged', loadVoices);
    };
  }, [tokens]);

  useEffect(() => {
    if (isAuthenticated) {
      fetchEvents();
      fetchAgenda();
    }
  }, [isAuthenticated]);

  const checkAuthStatus = async () => {
    try {
      const headers: any = {};
      if (tokens) headers["x-google-tokens"] = JSON.stringify(tokens);
      
      const url = tokens 
        ? `/api/auth/status?tokens=${encodeURIComponent(JSON.stringify(tokens))}`
        : "/api/auth/status";
      
      const res = await fetch(url, { 
        credentials: "include",
        headers
      });
      const data = await res.json();
      const hasValidTokens = !!(tokens && Object.keys(tokens).length > 0);
      setIsAuthenticated(data.isAuthenticated || hasValidTokens);
      addLog(`Auth status: ${data.isAuthenticated ? "PRIJAVLJEN" : "NISTE PRIJAVLJENI"}`);
      addLog(`Server AI Key: ${data.hasApiKey ? "PRISUTAN" : "NEDOSTAJE"}`);
    } catch (err) {
      console.error("Auth check failed", err);
      const hasValidTokens = !!(tokens && Object.keys(tokens).length > 0);
      setIsAuthenticated(hasValidTokens);
    }
  };

  const fetchEvents = async () => {
    addLog("Dohvatam događaje...");
    try {
      const url = tokens 
        ? `/api/calendar/events?tokens=${encodeURIComponent(JSON.stringify(tokens))}`
        : "/api/calendar/events";

      const res = await fetch(url, { credentials: "include" });
      if (res.ok) {
        const data = await res.json();
        addLog(`Dohvaćeno ${data.length} događaja`);
        setEvents(data);
      } else {
        addLog(`Greška pri dohvatu: ${res.status}`);
      }
    } catch (err) {
      addLog("Greška u fetchEvents");
      console.error("Failed to fetch events", err);
    }
  };

  const handleLogin = async () => {
    // Open window immediately to avoid iOS popup blocker
    const authWindow = window.open("about:blank", "oauth_popup", "width=600,height=700");
    
    try {
      const res = await fetch("/api/auth/url");
      const { url } = await res.json();
      if (authWindow) {
        authWindow.location.href = url;
      }
    } catch (err) {
      if (authWindow) authWindow.close();
      setError("Neuspešno pokretanje prijave.");
    }
  };

  const handleLogout = async () => {
    await fetch("/api/auth/logout", { credentials: "include" });
    setIsAuthenticated(false);
    setTokens(null);
    localStorage.removeItem("google_calendar_tokens");
    setEvents([]);
  };

  const [audioLevel, setAudioLevel] = useState(0);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const animationFrameRef = useRef<number | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Float32Array[]>([]);

  const startRecording = async () => {
    addLog("Početak snimanja...");
    setError(null);
    setAudioLevel(0);
    setProcessingStatus("Inicijalizacija mikrofona...");
    audioChunksRef.current = [];
    
    // Prime speech synthesis for mobile and desktop browsers on first interaction
    if (window.speechSynthesis && isTTSEnabled) {
      window.speechSynthesis.resume();
      const utter = new SpeechSynthesisUtterance("");
      utter.volume = 0.01; // Tiny volume to ensure it's "real" for the browser
      window.speechSynthesis.speak(utter);
    }
    
    if (!audioContextRef.current) {
      addLog("Kreiranje AudioContext-a");
      const AudioContextClass = (window as any).AudioContext || (window as any).webkitAudioContext;
      try {
        audioContextRef.current = new AudioContextClass({ sampleRate: 16000 });
      } catch (e) {
        addLog("Fallback na default AudioContext");
        audioContextRef.current = new AudioContextClass();
      }
    }
    
    if (audioContextRef.current!.state === 'suspended') {
      addLog("Resuming AudioContext");
      await audioContextRef.current!.resume();
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ 
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true // Re-enabled AGC to help AI handle quiet inputs
        } 
      });
      addLog("Mikrofon odobren");
      streamRef.current = stream;
      
      const source = audioContextRef.current!.createMediaStreamSource(stream);
      
      // High Pass Filter to reduce low-frequency noise (heater/fan rumble)
      const hpf = audioContextRef.current!.createBiquadFilter();
      hpf.type = "highpass";
      hpf.frequency.value = 150; // Cut everything below 150Hz
      
      // Connect: source -> hpf -> analyser & processor
      source.connect(hpf);
      
      analyserRef.current = audioContextRef.current!.createAnalyser();
      analyserRef.current.fftSize = 2048;
      hpf.connect(analyserRef.current);

      const processor = audioContextRef.current!.createScriptProcessor(4096, 1, 1);
      processorRef.current = processor;
      hpf.connect(processor);
      processor.connect(audioContextRef.current!.destination);

      processor.onaudioprocess = (e) => {
        if (isRecordingRef.current) {
          const inputData = e.inputBuffer.getChannelData(0);
          audioChunksRef.current.push(new Float32Array(inputData));
        }
      };
      
      const updateLevel = () => {
        if (!analyserRef.current) return;
        const dataArray = new Uint8Array(analyserRef.current.frequencyBinCount);
        analyserRef.current.getByteTimeDomainData(dataArray);
        
        let sumSquares = 0;
        for (let i = 0; i < dataArray.length; i++) {
          const amplitude = (dataArray[i] - 128) / 128; // Normalize to -1 to 1
          sumSquares += amplitude * amplitude;
        }
        
        const rms = Math.sqrt(sumSquares / dataArray.length);
        // High-sensitivity logarithmic scale (dB)
        // We want -40dB to be visible and -15dB to be "red zone"
        const db = 20 * Math.log10(rms + 0.00001);
        
        // Map -45dB (0%) to -15dB (100%) for maximum visual responsiveness
        const level = Math.max(0, (db + 45) * 3.33); 
        
        setAudioLevel(Math.min(100, Math.round(level)));
        animationFrameRef.current = requestAnimationFrame(updateLevel);
      };
      updateLevel();

      isRecordingRef.current = true;
      setIsRecording(true);
      setProcessingStatus("Slušam...");
      addLog("Snimanje u toku");
    } catch (err) {
      addLog("Greška sa mikrofonom");
      console.error("Microphone error:", err);
      setError("Mikrofon nije dostupan. Molimo dozvolite pristup u podešavanjima.");
    }
  };

  const stopRecording = async () => {
    addLog("Zaustavljanje snimanja...");
    if (!isRecordingRef.current) return;
    isRecordingRef.current = false;
    setIsRecording(false);
    setIsProcessing(true);
    setProcessingStatus("Obrađujem zvuk...");

    if (animationFrameRef.current) cancelAnimationFrame(animationFrameRef.current);
    
    if (processorRef.current) {
      processorRef.current.disconnect();
      processorRef.current.onaudioprocess = null;
    }

    if (streamRef.current) {
      streamRef.current.getTracks().forEach(track => track.stop());
    }

    try {
      if (audioChunksRef.current.length === 0) {
        addLog("Nema audio podataka!");
        throw new Error("Nema snimljenih podataka. Proverite mikrofon.");
      }

      addLog(`Prikupljeno ${audioChunksRef.current.length} delova zvuka`);
      const totalLength = audioChunksRef.current.reduce((acc, chunk) => acc + chunk.length, 0);
      const result = new Float32Array(totalLength);
      let offset = 0;
      for (const chunk of audioChunksRef.current) {
        result.set(chunk, offset);
        offset += chunk.length;
      }

      const audioBuffer = audioContextRef.current!.createBuffer(1, totalLength, audioContextRef.current!.sampleRate);
      audioBuffer.getChannelData(0).set(result);
      const wavBlob = audioBufferToWav(audioBuffer);
      
      processAudio(wavBlob, "audio/wav");
    } catch (err: any) {
      addLog(`Greška u stopRecording: ${err.message}`);
      setError(err.message || "Greška pri čuvanju snimka.");
      setIsProcessing(false);
    }
  };

  const processAudio = async (blob: Blob, mimeType: string) => {
    setIsProcessing(true);
    setError(null);
    const sizeInKb = Math.round(blob.size / 1024);
    setProcessingStatus(`AI analizira (${sizeInKb} KB)...`);
    addLog("Slanje AI-u (server-side)...");
    
    try {
      const reader = new FileReader();
      reader.readAsDataURL(blob);
      reader.onloadend = async () => {
        const resultStr = reader.result as string;
        if (!resultStr || !resultStr.includes(",")) {
          addLog("FileReader greška");
          setError("Greška pri čitanju audio zapisa.");
          setIsProcessing(false);
          return;
        }
        const base64Audio = resultStr.split(",")[1];
        
        let promptSnippet = "";
        
        // Use a generic prompt that allows AI to decide if it's a search or an event
        promptSnippet = `Analiziraj priloženi audio snimak na srpskom jeziku.
          
          AKO KORISNIK PITA NEŠTO (npr. "Kada mi je sledeća proba?", "Šta imam sutra?"):
          - Koristi listu događaja ispod za odgovor.
          - Lista događaja: ${JSON.stringify(agenda.slice(0, 10))}
          - Vrati ISKLJUČIVO JSON: {"answer": "Vaš odgovor na srpskom na osnovu agende"}
          
          AKO KORISNIK DODUJE/MENJA DOGAĐAJ:
          - Izvuci: summary, location, description, start, end, attendees.
          ${extractedEvent ? `- MODIFIKUJ postojeći događaj: ${JSON.stringify(extractedEvent)}` : ""}
          - Trenutno vreme: ${new Date().toLocaleString()}
          - Pravila:
            1. Polja: summary, location, description, start, end, attendees.
            2. PAMETNO TRAJANJE: Ako nije naglašeno: "Kafa" (30 min), "Proba" (3h), "Koncert" (5h), "Sastanak" (1h), "Večera" (1.5h).
            3. Struktura za start/end: {"dateTime": "YYYY-MM-DDTHH:mm:SS"}.
            4. Specijalne komande:
               - "moj bend": Dodaj SVU devetoro: ${BAND_EMAILS.join(", ")}.
               ${customShortcuts.map(s => `- "Dodaj ${s.name}": ${s.email}`).join("\n               ")}
            5. IGNORIŠI ŠUM. Fokusiraj se na jasne srpske reči.
          - Vrati ISKLJUČIVO čist JSON objekat.`;

        const fullPrompt = promptSnippet;

        try {
          // Final check for API key
          const cleanManualKey = manualKey.trim();
          const apiKeyToUse = cleanManualKey || serverApiKey || SERVER_API_KEY;
          
          if (!apiKeyToUse || apiKeyToUse === "undefined" || apiKeyToUse === "") {
            addLog("AI Greška: API ključ nije pronađen");
            throw new Error("Gemini API ključ nije podešen. Proverite podešavanja u aplikaciji (ikona 'plus' gore desno) ili u AI Studio platformi.");
          }

          addLog(`Korišćenje AI ključa: ${cleanManualKey ? "Ručni (Sakupljen)" : "Sistemski"}`);
          const currentGenAI = new GoogleGenAI({ apiKey: apiKeyToUse });

          // Client-side AI extraction as per skill guidelines
          const response: GenerateContentResponse = await currentGenAI.models.generateContent({
            model: "gemini-3-flash-preview",
            contents: {
              parts: [
                { text: fullPrompt },
                { inlineData: { mimeType: "audio/wav", data: base64Audio } }
              ]
            },
            config: {
              responseMimeType: "application/json"
            }
          });

          const text = response.text;
          if (!text) throw new Error("AI vratio prazan odgovor.");

          addLog("AI odgovor primljen");
          let data;
          try {
            const jsonMatch = text.match(/\{[\s\S]*\}/);
            data = JSON.parse(jsonMatch ? jsonMatch[0] : text);
          } catch (e) {
            console.error("Parse error:", text);
            throw new Error("Neuspelo tumačenje AI odgovora.");
          }

          if (data.answer) {
            speak(data.answer);
            addLog(`AI Odgovor: ${data.answer}`);
            setIsProcessing(false);
            return;
          }

          // Normalize start/end fields to Google Calendar API format
          const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/Belgrade";
          
          const normalizeTime = (field: any) => {
            if (!field) return field;
            if (typeof field === "string") {
              return { dateTime: field, timeZone: tz };
            }
            if (typeof field === "object") {
              return { 
                dateTime: field.dateTime || field.date || "", 
                timeZone: field.timeZone || tz 
              };
            }
            return field;
          };

          if (data.start) data.start = normalizeTime(data.start);
          if (data.end) data.end = normalizeTime(data.end);

          // Normalize attendees
          if (data.attendees && Array.isArray(data.attendees)) {
            data.attendees = data.attendees.map((a: any) => {
              if (typeof a === 'string') return { email: a };
              return a;
            });
          }
          
          setExtractedEvent(data);
          speak("Evo događaja oprosti sarmange");
        } catch (aiErr: any) {
          addLog(`AI Greška: ${aiErr.message}`);
          setError(aiErr.message || "AI nije uspeo da obradi snimak.");
        } finally {
          setIsProcessing(false);
          setProcessingStatus("");
        }
      };
    } catch (err: any) {
      addLog(`Processing error: ${err.message}`);
      setIsProcessing(false);
    }
  };

  const saveEvent = async () => {
    addLog("Čuvanje događaja...");
    if (!extractedEvent) return;
    setIsProcessing(true);
    setError(null);
    
    try {
      // Ensure tokens are fresh from localStorage for mobile reliability
      const currentTokens = tokens || JSON.parse(localStorage.getItem("google_calendar_tokens") || "null");
      
      if (!currentTokens) {
        addLog("Nema tokena za čuvanje");
        setError("Sesija je istekla. Molimo prijavite se ponovo.");
        setIsAuthenticated(false);
        return;
      }

      addLog("Šaljem na server...");
      const res = await fetch("/api/calendar/events", {
        method: "POST",
        headers: { 
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ 
          event: extractedEvent,
          tokens: currentTokens 
        }),
        credentials: "include",
      });
      if (res.ok) {
        addLog("Događaj sačuvan!");
        speak("Događaj je uspešno sačuvan u vaš kalendar.");
        setExtractedEvent(null);
        // Refresh both
        setTimeout(() => {
          fetchEvents();
          fetchAgenda();
        }, 1200);
      } else {
        const data = await res.json();
        addLog(`Greška pri čuvanju: ${res.status}`);
        setError(`Greška: ${data.error}`);
      }
    } catch (err) {
      addLog("Greška u saveEvent");
      setError("Neuspešno čuvanje događaja.");
    } finally {
      setIsProcessing(false);
    }
  };

  if (isAuthenticated === null) {
    return (
      <div className={cn(
        "min-h-screen flex items-center justify-center transition-colors duration-300",
        isDarkMode ? "bg-[#0A0A0A]" : "bg-[#FBFBFA]"
      )}>
        <Loader2 className={cn(
          "w-8 h-8 animate-spin",
          isDarkMode ? "text-white opacity-20" : "text-black opacity-20"
        )} />
      </div>
    );
  }

  return (
    <div 
      className={cn(
        "min-h-screen font-sans p-4 md:p-8 transition-colors duration-300",
        isDarkMode ? "bg-[#0A0A0A] text-[#FBFBFA]" : "bg-[#FBFBFA] text-[#1A1A1A]"
      )}
    >
      <div className="max-w-4xl mx-auto">
        {/* Settings Modal */}
        <AnimatePresence>
          {showSettings && (
            <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
              <motion.div 
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                onClick={() => setShowSettings(false)}
                className="absolute inset-0 bg-black/40 backdrop-blur-sm"
              />
              <motion.div 
                initial={{ scale: 0.9, opacity: 0, y: 20 }}
                animate={{ scale: 1, opacity: 1, y: 0 }}
                exit={{ scale: 0.9, opacity: 0, y: 20 }}
                className="bg-white dark:bg-[#1A1A1A] rounded-[32px] p-8 shadow-2xl w-full max-w-md relative z-10 border border-black/[0.03] dark:border-white/[0.03]"
              >
                <div className="flex justify-between items-center mb-6">
                  <h3 className="text-xl font-semibold dark:text-white">Podešavanja AI ključa</h3>
                  <button onClick={() => setShowSettings(false)} className="p-2 hover:bg-black/5 dark:hover:bg-white/10 rounded-full text-black/40 dark:text-white/50 hover:text-black dark:hover:text-white transition-colors">
                    <X className="w-5 h-5" />
                  </button>
                </div>
                
                <div className="space-y-6">
                  <div className="space-y-2">
                    <label className="text-xs font-bold uppercase tracking-widest text-black/40 dark:text-white/50">Gemini API Ključ</label>
                    <input 
                      type="password"
                      value={manualKey}
                      onChange={(e) => setManualKey(e.target.value)}
                      placeholder="Nalepite ključ ovde..."
                      className="w-full bg-[#F5F5F0] dark:bg-black/40 border-none rounded-2xl px-4 py-3 text-sm focus:ring-2 focus:ring-black dark:focus:ring-white outline-none dark:text-white dark:placeholder:text-white/20"
                    />
                  </div>

                  <div className="space-y-3 pt-2">
                    <label className="text-xs font-bold uppercase tracking-widest text-black/40 dark:text-white/50">Vaše Skraćenice (Prečice)</label>
                    <div className="space-y-2">
                      {customShortcuts.map((s, i) => (
                        <div key={i} className="flex gap-2 items-center">
                          <div className="flex-1 bg-black/5 dark:bg-white/5 px-4 py-2 rounded-xl text-xs flex justify-between items-center group">
                            <span className="font-bold text-black dark:text-white">{s.name}</span>
                            <span className="opacity-40 text-[10px]">{s.email}</span>
                            <button 
                              onClick={() => {
                                const next = customShortcuts.filter((_, idx) => idx !== i);
                                setCustomShortcuts(next);
                                localStorage.setItem("custom_shortcuts", JSON.stringify(next));
                              }}
                              className="opacity-0 group-hover:opacity-100 p-1 hover:text-red-500 transition-all"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </div>
                        </div>
                      ))}
                      <div className="flex gap-2">
                        <input id="new-name" placeholder="Ime" className="flex-1 bg-black/5 dark:bg-white/5 rounded-xl px-3 py-2 text-xs outline-none focus:ring-1 focus:ring-black/20 dark:text-white" />
                        <input id="new-email" placeholder="Email" className="flex-[2] bg-black/5 dark:bg-white/5 rounded-xl px-3 py-2 text-xs outline-none focus:ring-1 focus:ring-black/20 dark:text-white" />
                        <button 
                          onClick={() => {
                            const nInput = document.getElementById('new-name') as HTMLInputElement;
                            const eInput = document.getElementById('new-email') as HTMLInputElement;
                            if (nInput.value && eInput.value) {
                              const next = [...customShortcuts, { name: nInput.value, email: eInput.value }];
                              setCustomShortcuts(next);
                              localStorage.setItem("custom_shortcuts", JSON.stringify(next));
                              nInput.value = "";
                              eInput.value = "";
                            }
                          }}
                          className="bg-black dark:bg-white text-white dark:text-black px-3 rounded-xl hover:opacity-80"
                        >
                          +
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="flex gap-3 pt-4">
                    <button 
                      onClick={() => {
                        localStorage.setItem("manual_gemini_api_key", manualKey);
                        setShowSettings(false);
                        window.location.reload();
                      }}
                      className="flex-1 bg-black dark:bg-white text-white dark:text-black py-3 rounded-2xl font-medium hover:bg-black/80 dark:hover:bg-white/80 transition-colors"
                    >
                      Sačuvaj ključ
                    </button>
                    <button 
                      onClick={() => {
                        setManualKey("");
                        localStorage.removeItem("manual_gemini_api_key");
                        setShowSettings(false);
                        window.location.reload();
                      }}
                      className="px-4 py-3 border border-black/10 dark:border-white/10 rounded-2xl text-sm font-medium hover:bg-red-50 dark:hover:bg-red-900/20 hover:text-red-600 dark:hover:text-red-400 dark:text-white/60 transition-colors"
                    >
                      Obriši
                    </button>
                  </div>
                </div>
              </motion.div>
            </div>
          )}
        </AnimatePresence>

        {/* Diagnostic Overlay */}
        <AnimatePresence>
          {showDiagnostics && (
            <div className="fixed inset-0 z-[200] flex items-end p-4 pointer-events-none">
              <motion.div 
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 20 }}
                className="bg-black/95 text-white p-6 rounded-[32px] font-mono text-[10px] w-full max-w-lg shadow-2xl border border-white/10 pointer-events-auto"
              >
                <div className="flex justify-between items-center mb-4">
                  <div className="flex items-center gap-2">
                    <div className="w-2 h-2 rounded-full bg-green-500 animate-pulse" />
                    <h4 className="text-xs font-bold uppercase tracking-wider text-green-400">Sistemska Dijagnostika</h4>
                  </div>
                  <button onClick={() => setShowDiagnostics(false)} className="p-2 hover:bg-white/10 rounded-full">
                    <X className="w-4 h-4" />
                  </button>
                </div>
                
                <div className="grid grid-cols-2 gap-x-4 gap-y-1 opacity-70 mb-4 border-b border-white/10 pb-4">
                  <p>MODE: {(import.meta as any).env.MODE || "prod"}</p>
                  <p>AUTH: {isAuthenticated ? "DA" : "NE"}</p>
                  <p>SERV: {isServerHealthy === true ? "OK" : isServerHealthy === false ? "ERR" : "WAIT"}</p>
                  <p>KEY: {(manualKey || serverApiKey || SERVER_API_KEY) ? "OK" : "NO"}</p>
                  <p className="col-span-2 truncate">HOST: {window.location.origin}</p>
                </div>

                <div className="space-y-1 max-h-40 overflow-y-auto custom-scrollbar">
                  {debugLogs.map((log, i) => (
                    <div key={i} className="flex gap-2">
                      <span className="opacity-30">[{i}]</span>
                      <span>{log}</span>
                    </div>
                  ))}
                </div>
              </motion.div>
            </div>
          )}
        </AnimatePresence>

        {/* Header */}
        <header className="flex justify-between items-center mb-16 relative z-50">
          <div className="flex items-center gap-3 group">
            <div className="w-10 h-10 bg-black dark:bg-white rounded-xl flex items-center justify-center shadow-sm transition-all duration-300">
              <Calendar className="w-5 h-5 text-white dark:text-black transition-all duration-300" />
            </div>
            <div>
              <h1 className="text-xl font-semibold tracking-tight text-black dark:text-white transition-colors duration-300">
                Glasovni Kalendar
              </h1>
            </div>
          </div>
          <div className="flex items-center gap-4 sm:gap-6">
            <button
              onClick={() => setIsTTSEnabled(prev => !prev)}
              className={cn(
                "p-2 hover:bg-black/5 dark:hover:bg-white/10 rounded-full transition-colors",
                isTTSEnabled ? "text-green-500 bg-green-500/10" : isDarkMode ? "text-white/70 hover:text-white" : "text-black/60 hover:text-black"
              )}
              title={isTTSEnabled ? "Glasovni odgovori aktivni" : "Glasovni odgovori isključeni"}
            >
              <Volume2 className="w-5 h-5" />
            </button>
            <button
              onClick={() => window.location.reload()}
              className={cn(
                "p-2 hover:bg-black/5 dark:hover:bg-white/10 rounded-full transition-colors",
                isDarkMode ? "text-white/70 hover:text-white" : "text-black/60 hover:text-black"
              )}
              title="Osveži aplikaciju"
            >
              <RefreshCw className="w-5 h-5" />
            </button>
            <button 
              onClick={() => setShowSettings(true)}
              className={cn(
                "p-2 hover:bg-black/5 dark:hover:bg-white/10 rounded-full transition-colors",
                isDarkMode ? "text-white/70 hover:text-white" : "text-black/60 hover:text-black"
              )}
              title="Podešavanja"
            >
              <Settings className="w-5 h-5" />
            </button>
            {isAuthenticated ? (
              <button 
                onClick={handleLogout}
                className={cn(
                  "text-sm font-medium transition-opacity flex items-center gap-2",
                  isDarkMode ? "text-white/70 hover:text-white" : "text-black/60 hover:text-black"
                )}
              >
                <LogOut className="w-4 h-4" /> <span className="hidden sm:inline">Odjavi se</span>
              </button>
            ) : (
              <button 
                onClick={handleLogin}
                className="bg-black dark:bg-white text-white dark:text-black px-5 py-2 rounded-full text-sm font-medium hover:bg-black/80 dark:hover:bg-white/80 transition-colors"
              >
                Prijavi se
              </button>
            )}
          </div>
        </header>

        {!isAuthenticated ? (
          <div className="text-center py-32 max-w-xl mx-auto">
            <h2 className="text-5xl font-bold tracking-tight mb-6 leading-[1.1]">Organizujte svoj život glasom.</h2>
            <p className="text-xl text-black/60 dark:text-white/70 mb-10 leading-relaxed">
              Povežite svoj Google kalendar i dodajte događaje jednostavnim govorom. Bez kucanja, bez komplikacija.
            </p>
            <button 
              onClick={handleLogin}
              className="bg-black dark:bg-white text-white dark:text-black px-10 py-4 rounded-full text-lg font-medium hover:bg-black/80 dark:hover:bg-white/80 transition-all shadow-xl hover:scale-[1.02] active:scale-[0.98]"
            >
              Započni odmah
            </button>
          </div>
        ) : (
          <div className="max-w-xl mx-auto">
            <div className="space-y-8">
              <div className="bg-white dark:bg-[#1A1A1A] rounded-[24px] p-5 soft-shadow border border-black/[0.03] dark:border-white/[0.03] transition-colors">
                <div className="flex flex-col items-center justify-center py-5">
                  <button
                    onClick={isRecording ? stopRecording : startRecording}
                    className={cn(
                      "w-28 h-28 rounded-full flex items-center justify-center transition-all shadow-2xl relative z-10 active:scale-90",
                      isRecording ? "bg-red-500" : "bg-black dark:bg-white"
                    )}
                  >
                    {isRecording ? (
                      <MicOff className="w-10 h-10 text-white" />
                    ) : (
                      <Mic className="w-10 h-10 text-white dark:text-black" />
                    )}
                    {isRecording && (
                      <>
                        <motion.div
                          animate={{ 
                            scale: 1 + (audioLevel / 100) * 0.5,
                            opacity: 0.1 + (audioLevel / 100) * 0.4
                          }}
                          transition={{ type: "spring", stiffness: 300, damping: 20 }}
                          className="absolute inset-0 bg-red-500 rounded-full -z-10"
                        />
                        {/* Secondary outer pulse for high volume */}
                        {audioLevel > 50 && (
                          <motion.div
                            initial={{ scale: 1, opacity: 0.5 }}
                            animate={{ scale: 2, opacity: 0 }}
                            transition={{ duration: 0.5, repeat: Infinity }}
                            className="absolute inset-0 bg-red-500 rounded-full -z-20"
                          />
                        )}
                      </>
                    )}
                  </button>
                  
                  {/* Real-time Meter Bar */}
                  {isRecording && (
                    <div className="mt-6 w-32 h-1 bg-black/5 dark:bg-white/5 rounded-full overflow-hidden">
                      <motion.div 
                        initial={{ width: 0 }}
                        animate={{ width: `${audioLevel}%` }}
                        className={cn(
                          "h-full transition-colors",
                          audioLevel > 70 ? "bg-red-500" : "bg-green-500"
                        )}
                      />
                    </div>
                  )}

                  <p className="mt-8 text-base font-medium text-black/30 dark:text-white/40">
                    {isRecording ? "Slušam..." : extractedEvent ? "Reci šta želiš da promeniš" : "Klikni da snimiš poruku"}
                  </p>
                  
                  {isProcessing && (
                    <div className="mt-6 flex items-center gap-3 text-black dark:text-white">
                      <Loader2 className="w-5 h-5 animate-spin opacity-60" />
                      <span className="text-sm font-medium opacity-80 dark:text-white/80">
                        {processingStatus || "Obrađujem..."}
                      </span>
                    </div>
                  )}
                </div>

                {/* Conflict Warning */}
                {extractedEvent && agenda.some(item => {
                  const agendaStart = new Date(item.start.dateTime || item.start.date);
                  const agendaEnd = new Date(item.end.dateTime || item.end.date);
                  const eventStart = new Date(extractedEvent.start.dateTime);
                  const eventEnd = new Date(extractedEvent.end.dateTime);
                  return (eventStart < agendaEnd && eventEnd > agendaStart);
                }) && (
                  <motion.div 
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: "auto" }}
                    className="mb-6 p-4 bg-yellow-500/10 border border-yellow-500/20 rounded-2xl flex items-center gap-3 text-yellow-600 dark:text-yellow-400 text-xs font-medium"
                  >
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <p>Pažnja: Postoji preklapanje sa već postojećim događajem.</p>
                  </motion.div>
                )}

                {error && (
                  <div className="mt-6 p-5 bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400 rounded-3xl flex items-start gap-3 text-sm border border-red-100 dark:border-red-900/30">
                    <AlertCircle className="w-5 h-5 shrink-0" />
                    <p className="leading-relaxed">{error}</p>
                  </div>
                )}

                {/* Debug Logs - Minimalist Collapsible */}
                <div className="mt-10 pt-8 border-t border-black/[0.03] dark:border-white/[0.03]">
                  <button 
                    onClick={() => setShowLogs(!showLogs)}
                    className="flex items-center gap-2 text-[10px] uppercase tracking-widest font-bold text-black/20 dark:text-white/30 hover:text-black/60 dark:hover:text-white/60 transition-opacity"
                  >
                    Sistemski status {showLogs ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                  </button>
                  <AnimatePresence>
                    {showLogs && (
                      <motion.div 
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: "auto", opacity: 1 }}
                        exit={{ height: 0, opacity: 0 }}
                        className="overflow-hidden"
                      >
                        <div className="bg-[#F9F9F8] dark:bg-white/5 rounded-2xl p-4 mt-4 font-mono text-[10px] space-y-1.5 max-h-40 overflow-y-auto dark:text-white/60">
                          {debugLogs.map((log, i) => (
                            <div key={i} className="opacity-60">{log}</div>
                          ))}
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              </div>

              {/* Agenda Section */}
              <div className="mt-12 mb-20 animate-fade-in">
                <div className="flex items-center justify-between mb-6 px-2">
                  <div className="flex items-center gap-3">
                    <div className="w-8 h-8 rounded-lg bg-black/5 dark:bg-white/5 flex items-center justify-center">
                      <CalendarDays className="w-4 h-4 text-black dark:text-white" />
                    </div>
                    <h3 className="text-lg font-bold tracking-tight text-black dark:text-white">Današnja Agenda</h3>
                  </div>
                  {isAgendaLoading && <Loader2 className="w-4 h-4 animate-spin opacity-40 text-black dark:text-white" />}
                </div>

                <div className="space-y-3">
                  {agenda.length > 0 ? (
                    agenda.map((event, idx) => (
                      <motion.div
                        key={event.id || idx}
                        initial={{ opacity: 0, scale: 0.95 }}
                        animate={{ opacity: 1, scale: 1 }}
                        transition={{ delay: idx * 0.05 }}
                        className="bg-white/50 dark:bg-white/[0.02] border border-black/[0.03] dark:border-white/[0.03] p-5 rounded-[28px] flex items-center justify-between group hover:bg-white dark:hover:bg-white/[0.05] transition-all hover:soft-shadow"
                      >
                        <div className="flex items-center gap-4">
                          <div className="w-2 h-10 rounded-full bg-black/10 dark:bg-white/10 group-hover:bg-purple-500 transition-colors" />
                          <div>
                            <p className="font-bold text-black dark:text-white tracking-tight">{event.summary}</p>
                            <p className="text-xs text-black/40 dark:text-white/40 mt-0.5">
                              {new Date(event.start.dateTime || event.start.date).toLocaleTimeString('sr-RS', { hour: '2-digit', minute: '2-digit' })}
                              {" - "}
                              {new Date(event.end.dateTime || event.end.date).toLocaleTimeString('sr-RS', { hour: '2-digit', minute: '2-digit' })}
                            </p>
                          </div>
                        </div>
                        {event.htmlLink && (
                          <a 
                            href={event.htmlLink} 
                            target="_blank" 
                            rel="noopener noreferrer"
                            className="bg-black/5 dark:bg-white/5 p-2 rounded-xl opacity-0 group-hover:opacity-100 transition-opacity"
                          >
                            <ExternalLink className="w-4 h-4 text-black/40 dark:text-white/40" />
                          </a>
                        )}
                      </motion.div>
                    ))
                  ) : !isAgendaLoading && (
                    <div className="text-center py-10 opacity-30 italic text-sm text-black dark:text-white">
                      Nema predstojećih događaja za danas.
                    </div>
                  )}
                </div>
              </div>

              <AnimatePresence>
                {extractedEvent && (
                  <motion.div
                    initial={{ opacity: 0, y: 30, scale: 0.98 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.95 }}
                    className="bg-white dark:bg-[#1A1A1A] rounded-[40px] p-10 soft-shadow border border-black/[0.03] dark:border-white/[0.03] transition-colors"
                  >
                    <div className="flex justify-between items-center mb-10">
                      <h3 className="text-2xl font-bold tracking-tight text-black dark:text-white">Pregled</h3>
                      <button onClick={() => setExtractedEvent(null)} className="p-2 hover:bg-black/5 dark:hover:bg-white/10 rounded-full transition-colors opacity-40 hover:opacity-100 dark:text-white/40 dark:hover:text-white">
                        <X className="w-5 h-5" />
                      </button>
                    </div>
                    
                    <div className="space-y-6 mb-12">
                      <div className="flex items-center gap-4">
                        <div className="w-10 h-10 rounded-2xl bg-black/5 dark:bg-white/5 flex items-center justify-center">
                          <Calendar className="w-5 h-5 text-black dark:text-white opacity-80" />
                        </div>
                        <span className="font-semibold text-xl tracking-tight text-black dark:text-white">{extractedEvent.summary}</span>
                      </div>
                      
                      <div className="flex items-start gap-4 text-sm">
                        <div className="w-10 h-10 rounded-2xl bg-black/5 dark:bg-white/5 flex items-center justify-center shrink-0">
                          <Clock className="w-5 h-5 text-black dark:text-white opacity-80" />
                        </div>
                        <div className="flex flex-col gap-1 py-1">
                          <span className="font-medium text-black/90 dark:text-white/90">
                            {new Date(extractedEvent.start.dateTime).toLocaleString('sr-RS', {
                              weekday: 'long',
                              day: 'numeric',
                              month: 'long',
                              hour: '2-digit',
                              minute: '2-digit'
                            })}
                          </span>
                          <span className="text-black/50 dark:text-white/50">
                            Trajanje do {new Date(extractedEvent.end.dateTime).toLocaleString('sr-RS', {
                              hour: '2-digit',
                              minute: '2-digit'
                            })}
                          </span>
                        </div>
                      </div>

                      {extractedEvent.location && (
                        <div className="flex items-center justify-between gap-4 text-sm">
                          <div className="flex items-center gap-4">
                            <div className="w-10 h-10 rounded-2xl bg-black/5 dark:bg-white/5 flex items-center justify-center shrink-0">
                              <MapPin className="w-5 h-5 text-black dark:text-white opacity-80" />
                            </div>
                            <span className="font-medium text-black/90 dark:text-white/90">{extractedEvent.location}</span>
                          </div>
                          <a 
                            href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(extractedEvent.location)}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="bg-blue-500/10 text-blue-600 dark:text-blue-400 p-2 rounded-xl hover:bg-blue-500/20 transition-colors"
                          >
                            <Navigation className="w-4 h-4" />
                          </a>
                        </div>
                      )}

                      {extractedEvent.description && (
                        <div className="flex items-start gap-4 text-sm">
                          <div className="w-10 h-10 rounded-2xl bg-black/5 dark:bg-white/5 flex items-center justify-center shrink-0">
                            <AlignLeft className="w-5 h-5 text-black dark:text-white opacity-80" />
                          </div>
                          <p className="font-medium text-black/60 dark:text-white/60 italic py-2 leading-relaxed">"{extractedEvent.description}"</p>
                        </div>
                      )}

                      {extractedEvent.attendees && extractedEvent.attendees.length > 0 && (
                        <div className="pt-6 border-t border-black/5 dark:border-white/5">
                          <div className="flex items-center gap-3 mb-4">
                            <Users className="w-5 h-5 text-black dark:text-white opacity-40" />
                            <span className="text-sm font-bold uppercase tracking-widest text-black/40 dark:text-white/40">Gosti ({extractedEvent.attendees.length})</span>
                          </div>
                          <div className="space-y-2">
                            {extractedEvent.attendees.map((a, i) => (
                              <div key={i} className="flex items-center gap-3 bg-black/5 dark:bg-white/5 p-3 rounded-2xl">
                                <div className="w-2 h-2 rounded-full bg-green-500" />
                                <span className="text-sm font-medium text-black/70 dark:text-white/80">{a.email}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="flex gap-4">
                      <button 
                        onClick={saveEvent}
                        disabled={isProcessing}
                        className="flex-[2] bg-black dark:bg-white text-white dark:text-black py-5 rounded-[24px] font-bold hover:bg-black/80 dark:hover:bg-white/80 transition-all flex items-center justify-center gap-3 disabled:opacity-50 shadow-xl hover:scale-[1.02] active:scale-[0.98]"
                      >
                        {isProcessing ? <Loader2 className="w-5 h-5 animate-spin" /> : <Check className="w-5 h-5" />}
                        Potvrdi
                      </button>
                      <button 
                        onClick={() => setExtractedEvent(null)}
                        className="flex-1 py-5 border border-black/10 dark:border-white/10 rounded-[24px] font-bold hover:bg-black/5 dark:hover:bg-white/5 transition-colors text-black/40 dark:text-white/50 hover:text-black dark:hover:text-white"
                      >
                        Otkaži
                      </button>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
