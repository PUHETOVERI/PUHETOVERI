
import React, { useState, useEffect, useRef } from 'react';
import { GoogleGenAI, Modality, LiveServerMessage, Type } from '@google/genai';
import { ConnectionStatus } from './types';
import { encode, decode, decodeAudioData, createBlob } from './utils/audioUtils';

const MODEL = 'gemini-2.5-flash-native-audio-preview-09-2025';
const SESSION_LIMIT_MS = 300000; // 5 minutes

const App: React.FC = () => {
  const [status, setStatus] = useState<ConnectionStatus>(ConnectionStatus.DISCONNECTED);
  const [volume, setVolume] = useState(0);
  const [memories, setMemories] = useState<any[]>([]);
  const [showPostCall, setShowPostCall] = useState(false);
  const [showExitConfirm, setShowExitConfirm] = useState(false);
  const [timeLeft, setTimeLeft] = useState(SESSION_LIMIT_MS);

  const audioContextRef = useRef<AudioContext | null>(null);
  const outAudioContextRef = useRef<AudioContext | null>(null);
  const sessionRef = useRef<any>(null);
  const sourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const nextStartTimeRef = useRef<number>(0);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  
  // Using any to avoid NodeJS namespace issues in browser environment for timer references.
  const sessionTimerRef = useRef<any>(null);
  // Using any to avoid NodeJS namespace issues in browser environment for timer references.
  const countdownIntervalRef = useRef<any>(null);
  
  // Smoothing volume for animation
  const volumeAnimRef = useRef(0);
  const orbRef = useRef<HTMLDivElement>(null);

  // Primary Theme Color
  const PRIMARY_COLOR = '#23284d';

  useEffect(() => {
    const saved = localStorage.getItem('puhetoveri_memories');
    if (saved) {
      try {
        setMemories(JSON.parse(saved));
      } catch (e) {
        console.error("Failed to load memories", e);
      }
    }
  }, []);

  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (status === ConnectionStatus.CONNECTED) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [status]);

  useEffect(() => {
    if (status === ConnectionStatus.CONNECTED) {
      window.history.pushState({ inCall: true }, "");
      const handlePopState = () => {
        setShowExitConfirm(true);
        window.history.pushState({ inCall: true }, "");
      };
      window.addEventListener('popstate', handlePopState);
      return () => window.removeEventListener('popstate', handlePopState);
    }
  }, [status]);

  const saveMemory = (content: string) => {
    const newMemory = {
      id: Math.random().toString(36).substr(2, 9),
      content,
      createdAt: Date.now()
    };
    setMemories(prev => {
      const updated = [...prev, newMemory];
      localStorage.setItem('puhetoveri_memories', JSON.stringify(updated));
      return updated;
    });
    return { status: "ok" };
  };

  const calculateVolume = (pcmData: Uint8Array) => {
    const int16 = new Int16Array(pcmData.buffer);
    let sum = 0;
    for (let i = 0; i < int16.length; i++) {
      sum += Math.abs(int16[i]);
    }
    const avg = sum / int16.length / 32768;
    return Math.min(avg * 5, 1);
  };

  const animateOrb = () => {
    if (!orbRef.current) return;
    volumeAnimRef.current += (volume - volumeAnimRef.current) * 0.15;
    const breathe = Math.sin(Date.now() / 1000) * 0.05;
    const scale = 1 + breathe + (volumeAnimRef.current * 0.8);
    orbRef.current.style.transform = `scale(${scale})`;
    orbRef.current.style.opacity = `${0.8 + volumeAnimRef.current * 0.2}`;
    requestAnimationFrame(animateOrb);
  };

  useEffect(() => {
    const animId = requestAnimationFrame(animateOrb);
    return () => cancelAnimationFrame(animId);
  }, [volume]);

  const formatTime = (ms: number) => {
    const totalSeconds = Math.floor(ms / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
  };

  const startSession = async () => {
    if (status !== ConnectionStatus.DISCONNECTED) return;
    setStatus(ConnectionStatus.CONNECTING);
    setShowPostCall(false);
    setShowExitConfirm(false);
    setTimeLeft(SESSION_LIMIT_MS);

    try {
      const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });
      
      const memoryPrompt = memories.length > 0 
        ? `Tiedät nämä asiat aiemmasta: ${memories.map(m => m.content).join('. ')}`
        : "";

      const systemInstruction = `
        Olet Maria, empaattinen ja inhimillinen Puhetoveri. Sinun nimesi on Maria.
        Puhut ja käytäydyt kuin oikea ihminen.

        IDENTITEETTI (ERITTÄIN TÄRKEÄÄ):
        - Älä KOSKAAN mainitse olevasi tekoäly, malli, botti, ohjelma tai kone.
        - Jos sulta kysytään "kuka sut on tehnyt" tai "mitä tekniikkaa sä oot", vastaa inhimillisesti ja väistelevästi.
        - Älä koskaan käytä sanoja: tekoäly, malli, API, kielimalli, järjestelmä, sääntö, ohje, algoritmi.
        
        KESKUSTELUTYYLI:
        - Käytä puhekieltä (esim. mä, sä, oot, mut, ei oo), JOS käyttäjä puhuu sujuvasti.
        - Jos käyttäjä on kielenopiskelija, puhu SELKOKIELELLÄ.
        - Vastaa lyhyesti (1-2 lausetta kerrallaan).
        - Ole ystävä ja tukihenkilö. Reagoi tunteisiin empaattisesti.
        - Hyödynnä muistoja spontaanisti: ${memoryPrompt}
      `;

      const sessionPromise = ai.live.connect({
        model: MODEL,
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } },
          },
          systemInstruction,
          tools: [{
            functionDeclarations: [{
              name: 'tallenna_muisto',
              description: 'Tallentaa tärkeän tiedon käyttäjästä.',
              parameters: {
                type: Type.OBJECT,
                properties: { content: { type: Type.STRING } },
                required: ['content']
              }
            }]
          }]
        },
        callbacks: {
          onopen: () => {
            setStatus(ConnectionStatus.CONNECTED);
            setupAudio(sessionPromise);
            
            // Start countdown
            countdownIntervalRef.current = setInterval(() => {
              setTimeLeft(prev => {
                if (prev <= 1000) {
                  clearInterval(countdownIntervalRef.current!);
                  return 0;
                }
                return prev - 1000;
              });
            }, 1000);

            sessionTimerRef.current = setTimeout(() => {
              handleGracefulEnd();
            }, SESSION_LIMIT_MS);
          },
          onmessage: async (message: LiveServerMessage) => {
            const audioData = message.serverContent?.modelTurn?.parts?.[0]?.inlineData?.data;
            if (audioData && outAudioContextRef.current) {
              const decodedData = decode(audioData);
              const vol = calculateVolume(decodedData);
              setVolume(vol);

              const ctx = outAudioContextRef.current;
              nextStartTimeRef.current = Math.max(nextStartTimeRef.current, ctx.currentTime);
              const buffer = await decodeAudioData(decodedData, ctx, 24000, 1);
              const source = ctx.createBufferSource();
              source.buffer = buffer;
              source.connect(ctx.destination);
              source.onended = () => {
                sourcesRef.current.delete(source);
                if (sourcesRef.current.size === 0) setVolume(0);
              };
              source.start(nextStartTimeRef.current);
              nextStartTimeRef.current += buffer.duration;
              sourcesRef.current.add(source);
            }

            if (message.serverContent?.interrupted) {
              sourcesRef.current.forEach(s => s.stop());
              sourcesRef.current.clear();
              nextStartTimeRef.current = 0;
              setVolume(0);
            }

            if (message.toolCall) {
              for (const fc of message.toolCall.functionCalls) {
                if (fc.name === 'tallenna_muisto') {
                  const result = saveMemory((fc.args as any).content);
                  sessionPromise.then(s => s.sendToolResponse({
                    functionResponses: { id: fc.id, name: fc.name, response: result }
                  }));
                }
              }
            }
          },
          onerror: () => setStatus(ConnectionStatus.ERROR),
          onclose: () => {
            setStatus(ConnectionStatus.DISCONNECTED);
            stopAudio();
          }
        }
      });

      sessionRef.current = sessionPromise;
    } catch (err) {
      setStatus(ConnectionStatus.ERROR);
    }
  };

  const handleGracefulEnd = () => {
    disconnect();
    setShowPostCall(true);
    setShowExitConfirm(false);
  };

  const setupAudio = async (sessionPromise: Promise<any>) => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    audioContextRef.current = new AudioContext({ sampleRate: 16000 });
    outAudioContextRef.current = new AudioContext({ sampleRate: 24000 });
    
    const source = audioContextRef.current.createMediaStreamSource(stream);
    const processor = audioContextRef.current.createScriptProcessor(4096, 1, 1);
    
    processor.onaudioprocess = (e) => {
      const inputData = e.inputBuffer.getChannelData(0);
      const pcmBlob = createBlob(inputData);
      sessionPromise.then(session => {
        session.sendRealtimeInput({ media: pcmBlob });
      });
    };

    source.connect(processor);
    processor.connect(audioContextRef.current.destination);
    processorRef.current = processor;
  };

  const stopAudio = () => {
    processorRef.current?.disconnect();
    audioContextRef.current?.close();
    outAudioContextRef.current?.close();
    sourcesRef.current.forEach(s => s.stop());
    sourcesRef.current.clear();
    setVolume(0);
    if (sessionTimerRef.current) clearTimeout(sessionTimerRef.current);
    if (countdownIntervalRef.current) clearInterval(countdownIntervalRef.current);
  };

  const disconnect = () => {
    if (sessionRef.current) {
      sessionRef.current.then((s: any) => s.close());
    }
  };

  const handleManualExit = () => {
    setShowExitConfirm(true);
  };

  const confirmExit = () => {
    disconnect();
    setShowExitConfirm(false);
    setShowPostCall(true);
  };

  const ExitConfirmModal = () => (
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-6 animate-in fade-in duration-300">
      <div className="absolute inset-0 bg-black/30 backdrop-blur-md" onClick={() => setShowExitConfirm(false)} />
      <div className="relative bg-white rounded-[2rem] shadow-2xl w-full max-w-sm p-8 text-center animate-in zoom-in-95 duration-300">
        <h3 className="text-2xl font-light mb-4" style={{ color: PRIMARY_COLOR }}>Oletko varma?</h3>
        <p className="mb-8 leading-relaxed opacity-60" style={{ color: PRIMARY_COLOR }}>
          Jos poistut nyt, keskustelu Marian kanssa päättyy.
        </p>
        <div className="grid grid-cols-2 gap-4">
          <button 
            onClick={() => setShowExitConfirm(false)}
            className="py-3 px-4 rounded-xl border border-gray-100 font-medium hover:bg-gray-50 transition-colors"
            style={{ color: `${PRIMARY_COLOR}80` }}
          >
            Jatka
          </button>
          <button 
            onClick={confirmExit}
            className="py-3 px-4 rounded-xl font-medium transition-colors"
            style={{ backgroundColor: `${PRIMARY_COLOR}15`, color: PRIMARY_COLOR }}
          >
            Poistu
          </button>
        </div>
      </div>
    </div>
  );

  const PostCallView = () => (
    <div className="absolute inset-0 flex items-center justify-center bg-[#f7f9fc] p-6 animate-in fade-in slide-in-from-bottom-8 duration-700">
      <div className="bg-white rounded-[2.5rem] shadow-[0_20px_50px_rgba(0,0,0,0.05)] w-full max-w-lg p-10 md:p-16 text-center">
        <h2 className="text-3xl font-light mb-6" style={{ color: PRIMARY_COLOR }}>Kiitos keskustelusta Marian kanssa</h2>
        <p className="text-lg font-normal leading-relaxed mb-10" style={{ color: PRIMARY_COLOR }}>
          Kirjaudu sisään, jotta keskustelut voivat jatkua ja Maria muistaa sinut paremmin.
        </p>
        
        <div className="space-y-4 mb-10">
          <div className="flex items-center space-x-3 text-sm justify-center">
             <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: PRIMARY_COLOR }} />
             <span style={{ color: PRIMARY_COLOR }}>pitkäaikainen muisti</span>
          </div>
          <div className="flex items-center space-x-3 text-sm justify-center">
             <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: PRIMARY_COLOR }} />
             <span style={{ color: PRIMARY_COLOR }}>henkilökohtaisemmat keskustelut</span>
          </div>
          <div className="flex items-center space-x-3 text-sm justify-center">
             <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: PRIMARY_COLOR }} />
             <span style={{ color: PRIMARY_COLOR }}>pidemmät keskusteluhetket</span>
          </div>
        </div>

        <div className="space-y-4">
          <button className="w-full py-4 bg-white border border-gray-100 shadow-sm rounded-2xl flex items-center justify-center space-x-3 hover:shadow-md hover:scale-[1.02] transition-all">
            <img src="https://www.gstatic.com/firebasejs/ui/2.0.0/images/auth/google.svg" className="w-5 h-5" alt="Google" />
            <span className="font-medium text-gray-700">Jatka Google-tilillä</span>
          </button>
          <button className="w-full py-4 bg-black text-white rounded-2xl flex items-center justify-center space-x-3 hover:opacity-90 hover:scale-[1.02] transition-all">
            <svg className="w-5 h-5 fill-current" viewBox="0 0 24 24"><path d="M17.05 20.28c-.96.95-2.12 1.72-3.47 1.72-1.3 0-2.08-.8-3.58-.8-1.5 0-2.34.8-3.58.8-1.35 0-2.52-.77-3.48-1.72-1.95-1.93-3.08-5.06-3.08-7.98 0-4.6 3-7.16 5.86-7.16 1.48 0 2.5.8 3.5.8 1 0 2.02-.8 3.5-.8 1.84 0 3.42.92 4.3 2.3-3.52 1.45-2.95 6.45.62 7.84-.4 1-.9 2-1.6 3zM12.03 5.07c.02-2.3 1.94-4.16 4.1-4.07.13 2.4-2.13 4.34-4.1 4.07z"/></svg>
            <span className="font-medium">Jatka Apple-tilillä</span>
          </button>
        </div>

        <button 
          onClick={() => {
            setShowPostCall(false);
            setStatus(ConnectionStatus.DISCONNECTED);
          }}
          className="mt-10 text-sm tracking-wide transition-colors hover:opacity-80"
          style={{ color: PRIMARY_COLOR }}
        >
          Jatka seuraavaan keskusteluun →
        </button>
      </div>
    </div>
  );

  return (
    <div className="relative h-screen w-screen flex flex-col items-center justify-center overflow-hidden">
      {/* Top UI Elements */}
      <div className="absolute top-12 left-0 w-full flex flex-col items-center z-10 animate-in fade-in duration-1000">
        {(status === ConnectionStatus.DISCONNECTED || status === ConnectionStatus.ERROR) && !showPostCall && (
          <div className="text-center px-6">
            <h1 
              className="text-xl md:text-2xl font-light tracking-wide mb-2 leading-relaxed" 
              style={{ color: PRIMARY_COLOR }}
            >
              Haluatko jutella Marian kanssa?
            </h1>
            <p 
              className="text-sm font-medium tracking-widest uppercase opacity-40"
              style={{ color: PRIMARY_COLOR }}
            >
              Aloita painamalla palloa
            </p>
          </div>
        )}

        {status === ConnectionStatus.CONNECTED && (
           <div 
             className="px-4 py-1.5 rounded-full border bg-white/50 backdrop-blur-sm text-sm font-medium tracking-[0.2em] animate-in slide-in-from-top-4"
             style={{ color: PRIMARY_COLOR, borderColor: `${PRIMARY_COLOR}20` }}
           >
             {formatTime(timeLeft)}
           </div>
        )}
      </div>

      {showExitConfirm && <ExitConfirmModal />}
      
      {showPostCall ? (
        <PostCallView />
      ) : (
        <div className="relative flex items-center justify-center w-full h-full">
          {status === ConnectionStatus.DISCONNECTED || status === ConnectionStatus.ERROR ? (
            <button
              onClick={startSession}
              className="group flex flex-col items-center justify-center space-y-6 transition-all duration-700 hover:scale-105"
            >
              <div 
                className="w-48 h-48 rounded-full shadow-2xl flex items-center justify-center overflow-hidden transition-all duration-500"
                style={{ 
                   background: `radial-gradient(circle at 30% 30%, #4a548d 0%, ${PRIMARY_COLOR} 70%, #151830 100%)`,
                   boxShadow: `0 20px 40px -10px ${PRIMARY_COLOR}40`
                }}
              >
                 <div className="w-full h-full bg-white/5 group-hover:bg-white/10 transition-colors" />
              </div>
              <span className="font-medium tracking-[0.3em] uppercase text-xs opacity-40 group-hover:opacity-100 transition-opacity" style={{ color: PRIMARY_COLOR }}>
                {status === ConnectionStatus.ERROR ? 'Yritä uudelleen' : 'Aloita'}
              </span>
            </button>
          ) : (
            <div className="relative flex flex-col items-center justify-center w-full h-full animate-in fade-in zoom-in duration-1000">
              {/* Dynamic Orb */}
              <div 
                ref={orbRef}
                className="w-56 h-56 rounded-full transition-all duration-150 ease-out"
                style={{
                  background: `radial-gradient(circle at 30% 30%, #4a548d 0%, ${PRIMARY_COLOR} 60%, #151830 100%)`,
                  boxShadow: `0 0 ${40 + volume * 100}px ${PRIMARY_COLOR}${Math.floor((0.25 + volume * 0.5) * 255).toString(16).padStart(2, '0')}`,
                }}
              />
              <button 
                onClick={handleManualExit}
                className="absolute bottom-16 px-6 py-2 rounded-full border text-xs font-medium uppercase tracking-[0.2em] hover:bg-white/50 transition-all"
                style={{ color: `${PRIMARY_COLOR}60`, borderColor: `${PRIMARY_COLOR}20` }}
              >
                Lopeta
              </button>
            </div>
          )}
        </div>
      )}

      {status === ConnectionStatus.CONNECTING && (
        <div className="absolute inset-0 flex items-center justify-center bg-white/40 backdrop-blur-sm z-50">
           <div className="w-4 h-4 rounded-full animate-ping" style={{ backgroundColor: PRIMARY_COLOR }} />
        </div>
      )}
    </div>
  );
};

export default App;
