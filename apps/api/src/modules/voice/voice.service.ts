import {
  Injectable,
  Inject,
  BadRequestException,
  BadGatewayException,
} from "@nestjs/common";
import { AppLogger } from "../../common/logger/app-logger";
import type { TokenStreamChunk } from "./token-stream.interface";
import type { VoiceStreamChunk } from "./interfaces/voice-stream.interface";
import { SentenceBuffer } from "./utils/sentence-buffer";
import { DisplayTextTracker } from "./utils/display-text";
import {
  type VoiceProvider,
  type STTRequest,
  type STTResponse,
  type TTSRequest,
  type TTSResponse,
  type TTSSession,
  type LanguageDetectionResponse,
  type SupportedLanguage,
  type VoiceListItem,
  type VoiceUsageScope,
  VOICE_PROVIDERS,
  UnsupportedLanguageError,
  VoiceProviderError,
} from "./providers/voice-provider.interface";
import { PrismaService } from "../../services/prisma.service";
import { UsageMeterService } from "../usage/usage-meter.service";
import { PREVIEW_AGENT_ID } from "./providers/tts-usage";
import {
  toSpeakableText,
  hasSpeakableContent,
} from "../../common/text/speakable-text";
import { type VoiceConfigDto, voiceConfigSchema } from "@repo/validation";

const DEFAULT_VOICE_CONFIG: VoiceConfigDto = Object.freeze(
  voiceConfigSchema.parse({}),
) as VoiceConfigDto;

/** Providers that should only be used in routing when no real provider is available */
const NON_ROUTABLE_PROVIDERS = new Set(["stub"]);

/** STT order: Sarvam handles every language; the rest are failover only. */
const STT_FAILOVER_ORDER = ["sarvam", "deepgram", "elevenlabs"] as const;

/** Providers that do not support TTS */
const NO_TTS_PROVIDERS = new Set(["deepgram"]);

/** Cache TTL: 60 seconds — balances freshness with DB load */
const VOICE_CONFIG_CACHE_TTL_MS = 60_000;

/** Voice catalog rarely changes — cache aggregated provider lists for 1 hour. */
const VOICE_LIST_CACHE_TTL_MS = 60 * 60 * 1000;

/** Preview audio for a (provider, voiceId, language) is deterministic — cache for 1 day. */
const VOICE_PREVIEW_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

// TTS input sanitisation lives in common/text/speakable-text.ts so every voice
// path (streaming widget turns, the non-streaming endpoint, WhatsApp voice notes)
// shares one definition of "what the agent says out loud". Re-exported here
// because this module is the historical import site.
export { toSpeakableText, hasSpeakableContent };

/** Render a personalised preview line per language. Falls back to English when the language
 *  isn't templated, and to a generic sample when the voice name isn't known. */
function renderPreviewSample(
  language: SupportedLanguage,
  voiceName?: string,
): string {
  const name = voiceName?.trim();

  if (!name) {
    const generic: Partial<Record<SupportedLanguage, string>> = {
      en: "Hello! This is a sample of my voice.",
      hi: "नमस्ते! यह मेरी आवाज़ का एक नमूना है।",
      mr: "नमस्कार! हे माझ्या आवाजाचे एक नमुना आहे.",
      bn: "নমস্কার! এটি আমার কণ্ঠের একটি নমুনা।",
      ta: "வணக்கம்! இது என் குரலின் ஒரு மாதிரி.",
      te: "నమస్కారం! ఇది నా స్వరం యొక్క ఒక నమూనా.",
      gu: "નમસ્તે! આ મારી અવાજનો એક નમૂનો છે.",
      kn: "ನಮಸ್ಕಾರ! ಇದು ನನ್ನ ಧ್ವನಿಯ ಒಂದು ಮಾದರಿ.",
      ml: "നമസ്കാരം! ഇത് എന്റെ ശബ്ദത്തിന്റെ ഒരു മാതൃകയാണ്.",
      pa: "ਸਤ ਸ੍ਰੀ ਅਕਾਲ! ਇਹ ਮੇਰੀ ਆਵਾਜ਼ ਦਾ ਇੱਕ ਨਮੂਨਾ ਹੈ।",
      or: "ନମସ୍କାର! ଏହା ମୋ ସ୍ୱରର ଏକ ନମୁନା।",
      hinglish: "Hello! Yeh meri awaaz ka ek sample hai.",
    };
    return generic[language] ?? generic.en!;
  }

  const personalised: Partial<Record<SupportedLanguage, string>> = {
    en: `Hello! My name is ${name}, nice to talk to you.`,
    hi: `नमस्ते! मेरा नाम ${name} है, आपसे बात करके अच्छा लगा।`,
    mr: `नमस्कार! माझं नाव ${name} आहे, तुमच्याशी बोलून आनंद झाला.`,
    bn: `নমস্কার! আমার নাম ${name}, আপনার সাথে কথা বলে ভালো লাগলো।`,
    ta: `வணக்கம்! என் பெயர் ${name}, உங்களுடன் பேசுவதில் மகிழ்ச்சி.`,
    te: `నమస్కారం! నా పేరు ${name}, మీతో మాట్లాడడం బాగుంది.`,
    gu: `નમસ્તે! મારું નામ ${name} છે, તમારી સાથે વાત કરીને આનંદ થયો.`,
    kn: `ನಮಸ್ಕಾರ! ನನ್ನ ಹೆಸರು ${name}, ನಿಮ್ಮೊಂದಿಗೆ ಮಾತನಾಡಿ ಸಂತೋಷವಾಯಿತು.`,
    ml: `നമസ്കാരം! എന്റെ പേര് ${name}, നിങ്ങളോട് സംസാരിക്കാൻ കഴിഞ്ഞത് സന്തോഷം.`,
    pa: `ਸਤ ਸ੍ਰੀ ਅਕਾਲ! ਮੇਰਾ ਨਾਮ ${name} ਹੈ, ਤੁਹਾਡੇ ਨਾਲ ਗੱਲ ਕਰਕੇ ਚੰਗਾ ਲੱਗਾ।`,
    or: `ନମସ୍କାର! ମୋ ନାମ ${name}, ଆପଣଙ୍କ ସହିତ କଥା ହୋଇ ଆନନ୍ଦ ହେଲା।`,
    hinglish: `Hello! Mera naam ${name} hai, aapse baat karke achha laga.`,
  };
  return personalised[language] ?? personalised.en!;
}

interface CachedVoiceConfig {
  config: VoiceConfigDto;
  expiresAt: number;
}

export interface ProviderVoiceList {
  provider: string;
  voices: VoiceListItem[];
}

interface CachedVoiceList {
  data: ProviderVoiceList[];
  expiresAt: number;
}

export interface VoicePreviewResult {
  audio: Buffer;
  audioFormat: string;
}

interface CachedVoicePreview {
  result: VoicePreviewResult;
  expiresAt: number;
}

@Injectable()
export class VoiceService {
  private readonly log = new AppLogger(VoiceService.name);
  private readonly registry = new Map<string, VoiceProvider>();
  private readonly sttProviders = new Map<string, VoiceProvider>();
  private readonly ttsProviders = new Map<string, VoiceProvider>();

  private readonly INDIAN_LANGUAGES = new Set<string>([
    "hi",
    "mr",
    "bn",
    "ta",
    "te",
    "gu",
    "kn",
    "ml",
    "pa",
    "or",
    "hinglish",
  ]);

  private readonly voiceConfigCache = new Map<string, CachedVoiceConfig>();
  private voiceListCache: CachedVoiceList | null = null;
  private voiceListInflight: Promise<ProviderVoiceList[]> | null = null;
  private readonly voicePreviewCache = new Map<string, CachedVoicePreview>();

  constructor(
    @Inject(VOICE_PROVIDERS) providers: VoiceProvider[],
    private readonly prisma: PrismaService,
    private readonly usageMeter: UsageMeterService,
  ) {
    for (const provider of providers) {
      this.registerProvider(provider);
    }
  }

  private registerProvider(provider: VoiceProvider): void {
    if (this.registry.has(provider.name)) {
      this.log.warn(
        "registerProvider",
        "provider already registered — overwriting",
        {
          provider: provider.name,
        },
      );
    }
    this.registry.set(provider.name, provider);

    if (NON_ROUTABLE_PROVIDERS.has(provider.name)) {
      this.log.info(
        "registerProvider",
        "registered voice provider (non-routable)",
        {
          provider: provider.name,
        },
      );
      return;
    }

    // Register in STT map
    this.sttProviders.set(provider.name, provider);

    // Register in TTS map — exclude providers that don't support TTS
    if (!NO_TTS_PROVIDERS.has(provider.name)) {
      this.ttsProviders.set(provider.name, provider);
    }

    this.log.info("registerProvider", "registered voice provider", {
      provider: provider.name,
    });
  }

  getProvider(name: string): VoiceProvider {
    const provider = this.registry.get(name);
    if (!provider) {
      throw new BadRequestException(`Unknown voice provider: "${name}"`);
    }
    return provider;
  }

  getRegisteredProviders(): string[] {
    return Array.from(this.registry.keys());
  }

  getProvidersInfo(): {
    name: string;
    stt: boolean;
    tts: boolean;
    languages: string[];
  }[] {
    return Array.from(this.registry.entries())
      .filter(([name]) => !NON_ROUTABLE_PROVIDERS.has(name))
      .map(([name, provider]) => ({
        name,
        stt: this.sttProviders.has(name),
        tts: this.ttsProviders.has(name),
        languages: [...provider.supportedLanguages],
      }));
  }

  /**
   * One billed STT call per voice turn. Sarvam `saaras:v3` transcribes every
   * language, English included, and detects the language in the same call.
   * Deepgram, then ElevenLabs, run only when the provider before them throws,
   * so a turn is never transcribed (and billed) twice. An agent's
   * `sttProvider` override is used as-is.
   *
   * The result carries the call's `usage`; the caller records it with
   * `recordSttUsage()` once it knows the conversation.
   */
  async transcribe(request: STTRequest): Promise<STTResponse> {
    const config = await this.getVoiceConfig(request.agentId);

    if (config.sttProvider) {
      const override = this.sttProviders.get(config.sttProvider);
      if (override) {
        this.log.info("transcribe", "using STT provider override", {
          agentId: request.agentId,
          provider: config.sttProvider,
        });
        return this.timed(override, request, `override=${config.sttProvider}`);
      }
      this.log.warn(
        "transcribe",
        "STT override not found — falling through to auto routing",
        {
          override: config.sttProvider,
        },
      );
    }

    const chain = STT_FAILOVER_ORDER.map((name) =>
      this.sttProviders.get(name),
    ).filter((p): p is VoiceProvider => !!p);
    if (chain.length === 0) {
      throw new BadGatewayException("No STT providers available");
    }

    let firstError: unknown;
    for (const [i, provider] of chain.entries()) {
      // Sarvam auto-detects with no hint. A failover provider has no detected
      // language to go on, so it gets the agent's default language instead.
      const languageHint =
        i === 0
          ? request.languageHint
          : (request.languageHint ??
            (config.defaultLanguage as SupportedLanguage | undefined));
      try {
        return await this.timed(
          provider,
          { ...request, languageHint },
          i === 0 ? "primary" : `failover-${i}`,
        );
      } catch (error) {
        firstError ??= error;
        this.log.warn("transcribe", "STT provider failed", {
          provider: provider.name,
          next: chain[i + 1]?.name ?? null,
          error: error instanceof Error ? error.message : "unknown",
        });
      }
    }
    throw firstError;
  }

  /** Wraps a provider call with consistent latency logging. Keeps transcribe() readable. */
  private async timed(
    provider: VoiceProvider,
    request: STTRequest,
    note: string,
  ): Promise<STTResponse> {
    const startTime = Date.now();
    const result = await provider.transcribe(request);
    const latencyMs = Date.now() - startTime;
    this.log.info("timed", "STT provider call complete", {
      provider: provider.name,
      detectedLanguage: result.detectedLanguage,
      latencyMs,
      note,
    });
    return result;
  }

  /**
   * Record the STT call behind `stt` in the usage ledger. Fire-and-forget.
   * Kept apart from transcribe() because the conversation (chatSessionId) is
   * usually resolved after the transcript, and some turns end before it is.
   */
  recordSttUsage(stt: STTResponse, scope: VoiceUsageScope): void {
    if (!stt.usage) return;
    this.usageMeter.record({
      organizationId: scope.organizationId ?? null,
      agentId: scope.agentId ?? null,
      chatSessionId: scope.chatSessionId ?? null,
      channel: scope.channel,
      feature: "STT",
      provider: stt.provider,
      model: stt.usage.model,
      providerRequestId: stt.usage.providerRequestId ?? null,
      quantities: { audioSeconds: stt.usage.audioSeconds },
      quantitySource: stt.usage.quantitySource,
      latencyMs: stt.latencyMs,
    });
  }

  async synthesize(request: TTSRequest): Promise<TTSResponse> {
    const config = await this.getVoiceConfig(request.agentId);
    const provider = this.resolveTTSProvider(config, request.language);
    const hasOverride = !!config.ttsProvider;
    this.log.info("synthesize", "TTS routing resolved", {
      agentId: request.agentId,
      language: request.language,
      provider: provider.name,
      override: hasOverride,
    });

    // Enrich the caller's request with the agent's saved voice config so the user-selected
    // voice (and speed) are honoured by every code path that calls synthesize() — including
    // the legacy non-streaming voiceConversation flow which never sets voiceId itself.
    // Caller-supplied values win (e.g., the public /synthesize endpoint may override).
    //
    // The text is reduced to speakable prose here rather than at each call site:
    // callers hand us whatever the LLM wrote (Markdown, links and all), and a TTS
    // engine pronounces every character of it.
    const speakableText = toSpeakableText(request.text);
    if (!hasSpeakableContent(speakableText)) {
      // Nothing left to say — the input was only a URL, emoji, or punctuation.
      // Synthesising the ORIGINAL text instead would defeat the strip entirely
      // (the engine would spell the URL out, which is the bug this exists to
      // fix), and Sarvam 400s on text with no language characters anyway. Fail
      // fast so callers take their no-audio path: WhatsApp falls back to a text
      // reply, the public endpoint returns TTS_FAILED. The streaming pipeline
      // never reaches here — it emits a text-only chunk for such sentences so
      // they still appear in the transcript.
      throw new BadRequestException("Text contains nothing speakable");
    }
    const enrichedRequest: TTSRequest = {
      ...request,
      text: speakableText,
      voiceId: request.voiceId ?? config.ttsVoiceId,
      speed: request.speed ?? config.ttsSpeed,
    };

    const startTime = Date.now();
    try {
      const result = await provider.synthesize(enrichedRequest);
      const latencyMs = Date.now() - startTime;
      this.log.info("synthesize", "TTS completed", {
        provider: provider.name,
        latencyMs,
      });
      return result;
    } catch (error) {
      if (
        error instanceof UnsupportedLanguageError ||
        error instanceof VoiceProviderError
      ) {
        this.log.warn(
          "synthesize",
          "primary TTS failed — attempting fallback",
          {
            provider: provider.name,
            error: error instanceof Error ? error.message : "unknown",
          },
        );
        return this.ttsFallback(enrichedRequest, provider.name, error);
      }
      this.log.error(
        "synthesize",
        "TTS failed with non-recoverable error",
        error,
        {
          provider: provider.name,
        },
      );
      throw error;
    }
  }

  async detectLanguage(
    audio: Buffer,
    audioFormat: string,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    agentId?: string,
  ): Promise<LanguageDetectionResponse> {
    // Route to Sarvam by default — best Indian language detection with 'unknown' language_code
    const sarvam = this.registry.get("sarvam");
    if (sarvam) {
      this.log.info("detectLanguage", "routing to sarvam (default)");
      return sarvam.detectLanguage(audio, audioFormat);
    }

    // Fallback: use first available provider
    const firstProvider = this.registry.values().next().value;
    if (!firstProvider) {
      this.log.error("detectLanguage", "no voice providers available");
      throw new BadGatewayException("No voice providers available");
    }
    this.log.warn(
      "detectLanguage",
      "sarvam unavailable — routing to first provider (fallback)",
      {
        provider: firstProvider.name,
      },
    );
    return firstProvider.detectLanguage(audio, audioFormat);
  }

  /**
   * Streams LLM tokens → sentence-bounded TTS audio chunks.
   *
   * PARALLEL TTS: Each sentence's TTS call is kicked off as soon as its
   * boundary is detected — we do NOT wait for the previous sentence's TTS to
   * complete. Audio chunks are still yielded IN ORDER (index 0, 1, 2, ...) so
   * playback is correct. The key win: total time ≈ max(TTS latencies), not
   * sum. On a typical 3-sentence response with ~2.5s TTS each, this is
   * ~5s faster.
   *
   * Why not await each TTS? Previously the outer `for await` loop would
   * BLOCK on each TTS call via `yield*`, which back-pressured the LLM token
   * stream: the next token couldn't be consumed until the current sentence's
   * TTS returned. That serialization was adding 5-8s of latency on top of
   * real inference time.
   */
  async *streamingTTS(
    tokenStream: AsyncGenerator<TokenStreamChunk>,
    language: string,
    agentId: string,
    config?: VoiceConfigDto,
    /** Who the TTS calls are billed to. */
    usage?: VoiceUsageScope,
    /** Aborted once nobody is listening: the remaining sentences come back as
     *  text only, so the reply still completes without paying for audio. */
    stopSpeaking?: AbortSignal,
  ): AsyncGenerator<VoiceStreamChunk> {
    const resolvedConfig = config ?? (await this.getVoiceConfig(agentId));
    if (resolvedConfig.ttsEnabled === false) {
      yield* this.streamTextOnly(tokenStream);
      return;
    }
    const provider = this.resolveTTSProvider(
      resolvedConfig,
      language as SupportedLanguage,
    );
    const lang = language as SupportedLanguage;
    const useStreaming = resolvedConfig.ttsStreaming === true;

    // Pattern A — persistent WS session (one WS for the whole voice turn).
    // Pipecat/LiveKit do this for Sarvam: avoids the ~150-300ms WS handshake
    // gap between sentences. Disabled for EL: their `/stream-input` endpoint
    // is unstable mid-stream; the proper fix is the `/multi-stream-input`
    // protocol which is a separate refactor.
    const providerStreamingDisabled = provider.name === "elevenlabs";
    const sessionEligible =
      useStreaming &&
      !providerStreamingDisabled &&
      typeof provider.openSynthesisSession === "function";

    if (sessionEligible) {
      yield* this.streamingTTSWithSession(
        tokenStream,
        lang,
        agentId,
        resolvedConfig,
        provider,
        usage,
        stopSpeaking,
      );
      return;
    }

    // Pattern B — per-sentence parallel TTS (legacy / fallback). Used when
    // the provider doesn't expose a session, when ttsStreaming is off, or
    // when WS streaming is force-disabled for the provider (EL).
    yield* this.streamingTTSPerSentence(
      tokenStream,
      lang,
      agentId,
      resolvedConfig,
      provider,
      usage,
      stopSpeaking,
    );
  }

  /**
   * Persistent-WS-session pipeline. One WS open for the entire voice turn;
   * sentences are synthesized sequentially on that single connection. This
   * eliminates the per-sentence WS handshake gap (~150-300ms) that's audible
   * after short sentences like "Certainly." Returning the audible win is the
   * whole point of moving to session-based TTS.
   *
   * Sentence ordering: LLM tokens stream in continuously, but each sentence's
   * synthesize() must finish (event_type=final) before the next is sent. This
   * is structurally serial — Sarvam's WS is single-context. The user still
   * gets continuous audio because Sarvam synthesises ~3x real-time, so by the
   * time the user finishes hearing sentence N, sentence N+1 has already
   * been synthesised and is queued at the network layer.
   */
  /**
   * "Speak replies aloud" is off: the visitor still talks, but the reply comes
   * back as text. Same sentence chunks as the audio paths with no audio, which
   * the widget already renders as text-only sentences.
   */
  private async *streamTextOnly(
    tokenStream: AsyncGenerator<TokenStreamChunk>,
  ): AsyncGenerator<VoiceStreamChunk> {
    const sentenceBuffer = new SentenceBuffer();
    let fullText = "";
    let sentenceIndex = 0;
    const displayText = new DisplayTextTracker(() => fullText);
    const toChunk = (sentence: string): VoiceStreamChunk => ({
      type: "audio",
      sentenceIndex: sentenceIndex++,
      subChunkIndex: 0,
      isFinalChunk: true,
      text: displayText.next(sentence),
      audio: "",
      audioFormat: "",
      audioDurationMs: null,
      ttsLatencyMs: 0,
    });

    for await (const chunk of tokenStream) {
      if (chunk.type === "item" && chunk.content) {
        fullText += chunk.content;
        for (const sentence of sentenceBuffer.addToken(chunk.content)) {
          yield toChunk(sentence);
        }
      }
    }
    const remaining = sentenceBuffer.flush();
    if (remaining) yield toChunk(remaining);

    yield { type: "end", fullText, totalSentences: sentenceIndex };
  }

  private async *streamingTTSWithSession(
    tokenStream: AsyncGenerator<TokenStreamChunk>,
    lang: SupportedLanguage,
    agentId: string,
    config: VoiceConfigDto,
    provider: VoiceProvider,
    usage: VoiceUsageScope | undefined,
    stopSpeaking: AbortSignal | undefined,
  ): AsyncGenerator<VoiceStreamChunk> {
    // openSynthesisSession is guaranteed by the caller's check, but TS can't
    // narrow that across the method boundary — fall through to per-sentence
    // mode defensively if the provider lost the capability between checks.
    if (typeof provider.openSynthesisSession !== "function") {
      yield* this.streamingTTSPerSentence(
        tokenStream,
        lang,
        agentId,
        config,
        provider,
        usage,
        stopSpeaking,
      );
      return;
    }

    const sentenceBuffer = new SentenceBuffer();
    let fullText = "";
    let sentenceIndex = 0;
    let successCount = 0;
    // Restores the newline/blank-line each sentence was preceded by, so the
    // client can append chunks verbatim and see the real layout while streaming.
    const displayText = new DisplayTextTracker(() => fullText);

    // Not awaited here: the WS handshake runs while the LLM prepares and
    // writes its first sentence, instead of before the LLM starts. The first
    // sentence awaits it; a failed open drops that sentence (and each later
    // one) to the batch fallback below rather than failing the turn.
    const sessionReady: Promise<TTSSession> = provider.openSynthesisSession({
      language: lang,
      agentId,
      voiceId: config.ttsVoiceId,
      speed: config.ttsSpeed,
      usage,
    });
    // Observed now so a failed open is never an unhandled rejection while no
    // sentence has awaited it yet.
    let openSettled = false;
    sessionReady.then(
      () => (openSettled = true),
      () => (openSettled = true),
    );
    // Nobody is listening any more: end the sentence being synthesised now
    // rather than waiting on its audio, so the turn goes on to finish the text.
    stopSpeaking?.addEventListener(
      "abort",
      () => {
        sessionReady.then((session) => session.close()).catch(() => undefined);
      },
      { once: true },
    );

    try {
      // Tokens stream in; we synthesise each sentence sequentially on the
      // session as it forms. The session itself manages the WS lifecycle.
      const renderSentence = async function* (
        this: VoiceService,
        sentence: string,
      ): AsyncGenerator<VoiceStreamChunk> {
        const idx = sentenceIndex++;
        const ttsStart = Date.now();
        let chunkCount = 0;
        let totalBytes = 0;
        let firstChunkLatencyMs: number | null = null;
        let lastAudioFormat = "audio/pcm; rate=24000";

        // Strip emoji/symbols before TTS — Sarvam rejects text with no language
        // characters. Keep the ORIGINAL `sentence` for the display `text` field
        // so the chat still shows emojis. If nothing speakable remains (an
        // emoji-only chunk like a trailing "🔧🤖"), emit a text-only chunk (shows
        // in the transcript, no audio) and skip synthesis — this is what
        // prevents the "voice synthesis unavailable for this sentence" error.
        // A sentence formed after the visitor left is text-only the same way.
        const speak = toSpeakableText(sentence);
        if (!hasSpeakableContent(speak) || stopSpeaking?.aborted) {
          yield {
            type: "audio",
            sentenceIndex: idx,
            subChunkIndex: 0,
            isFinalChunk: true,
            text: sentence,
            audio: "",
            audioFormat: lastAudioFormat,
            audioDurationMs: null,
            ttsLatencyMs: 0,
            ttsProtocol: "websocket",
          };
          // Count it as a rendered sentence so totalSentences matches the
          // per-sentence path (which also counts the emoji-only text chunk).
          successCount++;
          return;
        }

        try {
          const session = await sessionReady;
          for await (const chunk of session.synthesize(speak)) {
            if (stopSpeaking?.aborted) break;
            if (firstChunkLatencyMs === null) {
              firstChunkLatencyMs = chunk.latencyMs;
            }
            totalBytes += chunk.audio.length;
            lastAudioFormat = chunk.audioFormat;

            yield {
              type: "audio",
              sentenceIndex: idx,
              subChunkIndex: chunkCount,
              isFinalChunk: false,
              text: chunkCount === 0 ? sentence : "",
              audio: chunk.audio.toString("base64"),
              audioFormat: chunk.audioFormat,
              audioDurationMs: null,
              ttsLatencyMs: chunk.latencyMs,
              ttsProtocol: "websocket",
              ...(chunkCount === 0
                ? { wsFirstChunkLatencyMs: firstChunkLatencyMs }
                : {}),
            };
            chunkCount += 1;
          }
        } catch (err) {
          // The session was closed because the visitor left: no fallback.
          if (stopSpeaking?.aborted) return;
          // Mid-sentence session failure: if any chunks were yielded, accept
          // truncation (don't fall back — re-synthesising the full sentence
          // would double-play). If NO chunks yielded, fall back to batch HTTP.
          if (chunkCount > 0) {
            this.log.warn(
              "streamingTTSWithSession",
              "session synthesise mid-stream failure — accepting truncation",
              {
                sentenceIndex: idx,
                chunkCount,
                error: err instanceof Error ? err.message : "unknown",
              },
            );
            // emit the per-sentence final marker so analytics settle
            yield {
              type: "audio",
              sentenceIndex: idx,
              subChunkIndex: chunkCount,
              isFinalChunk: true,
              text: "",
              audio: "",
              audioFormat: lastAudioFormat,
              audioDurationMs: null,
              ttsLatencyMs: Date.now() - ttsStart,
              ttsProtocol: "websocket",
              wsChunkCount: chunkCount,
              wsTotalBytes: totalBytes,
            };
            successCount++;
            return;
          }
          // Zero chunks emitted — fall back to batch HTTP for this sentence.
          this.log.warn(
            "streamingTTSWithSession",
            "session synthesise failed before any chunks — falling back to batch",
            {
              sentenceIndex: idx,
              error: err instanceof Error ? err.message : "unknown",
            },
          );
          try {
            const batchResult = await provider.synthesize({
              text: speak,
              language: lang,
              agentId,
              voiceId: config.ttsVoiceId,
              speed: config.ttsSpeed,
              usage,
            });
            yield {
              type: "audio",
              sentenceIndex: idx,
              subChunkIndex: 0,
              isFinalChunk: true,
              text: sentence,
              audio: batchResult.audio.toString("base64"),
              audioFormat: batchResult.audioFormat,
              audioDurationMs: batchResult.durationMs ?? null,
              ttsLatencyMs: batchResult.latencyMs,
              ttsProtocol: "http",
            };
            successCount++;
            return;
          } catch (batchErr) {
            this.log.error(
              "streamingTTSWithSession",
              "batch fallback also failed for sentence",
              batchErr,
              {
                sentenceIndex: idx,
              },
            );
            yield {
              type: "error",
              errorCode: "TTS_ALL_PROVIDERS_FAILED",
              message: "Voice synthesis unavailable for this sentence",
              sentenceIndex: idx,
            };
            return;
          }
        }

        // Sentence completed cleanly — emit the per-sentence final marker.
        yield {
          type: "audio",
          sentenceIndex: idx,
          subChunkIndex: chunkCount,
          isFinalChunk: true,
          text: "",
          audio: "",
          audioFormat: lastAudioFormat,
          audioDurationMs: null,
          ttsLatencyMs: Date.now() - ttsStart,
          ttsProtocol: "websocket",
          wsChunkCount: chunkCount,
          wsTotalBytes: totalBytes,
        };
        successCount++;
      }.bind(this);

      // Drive the LLM token stream → sentence buffer → session.synthesize.
      // `display` carries the sentence WITH its original leading whitespace and
      // replaces the trimmed `text` on the way out, so the client's transcript
      // keeps list and paragraph structure mid-stream.
      const emit = async function* (
        this: VoiceService,
        sentence: string,
      ): AsyncGenerator<VoiceStreamChunk> {
        const display = displayText.next(sentence);
        for await (const c of renderSentence(sentence)) {
          if (c.type !== "audio") {
            yield c;
            continue;
          }
          yield {
            ...c,
            ttsProvider: provider.name,
            ...(c.text ? { text: display } : {}),
          };
        }
      }.bind(this);

      for await (const chunk of tokenStream) {
        if (chunk.type === "item" && chunk.content) {
          fullText += chunk.content;
          const sentences = sentenceBuffer.addToken(chunk.content);
          for (const sentence of sentences) {
            yield* emit(sentence);
          }
        }
      }
      // Tail (partial sentence without terminator)
      const remaining = sentenceBuffer.flush();
      if (remaining) {
        yield* emit(remaining);
      }
    } finally {
      const closed = sessionReady
        .then((session) => session.close())
        .catch(() => undefined);
      // A handshake still in flight must not hold up the end of the turn (an
      // LLM error or a client disconnect); the session closes once it opens.
      if (openSettled) await closed;
    }

    yield { type: "end", fullText, totalSentences: successCount };
  }

  /**
   * Per-sentence parallel pipeline (legacy / fallback). Opens a new WS or
   * fires a new batch HTTP request per sentence. Sentences synthesize in
   * parallel, yields stay in order. Used when:
   *   - provider doesn't implement `openSynthesisSession` (EL today)
   *   - ttsStreaming is OFF (batch HTTP path)
   *   - WS streaming is force-disabled for the provider
   */
  private async *streamingTTSPerSentence(
    tokenStream: AsyncGenerator<TokenStreamChunk>,
    lang: SupportedLanguage,
    agentId: string,
    config: VoiceConfigDto,
    provider: VoiceProvider,
    usage: VoiceUsageScope | undefined,
    stopSpeaking: AbortSignal | undefined,
  ): AsyncGenerator<VoiceStreamChunk> {
    const sentenceBuffer = new SentenceBuffer();
    const ttsPromises: Promise<VoiceStreamChunk[]>[] = [];
    // Display text per sentence, parallel-indexed with ttsPromises: TTS runs
    // concurrently here, so the yielder below can't tell which sentence a chunk
    // came from without it. See DisplayTextTracker for why the trimmed sentence
    // isn't good enough for the transcript.
    const displayTexts: string[] = [];
    let fullText = "";
    const displayText = new DisplayTextTracker(() => fullText);

    const wake: { fn: (() => void) | null } = { fn: null };
    const waitForNewPromise = () =>
      new Promise<void>((resolve) => {
        wake.fn = resolve;
      });
    const notifyYielder = () => {
      if (wake.fn) {
        wake.fn();
        wake.fn = null;
      }
    };

    let llmConsumerDone = false;
    let llmConsumerError: unknown = null;

    const llmConsumer = (async () => {
      try {
        for await (const chunk of tokenStream) {
          if (chunk.type === "item" && chunk.content) {
            fullText += chunk.content;
            const sentences = sentenceBuffer.addToken(chunk.content);
            for (const sentence of sentences) {
              displayTexts.push(displayText.next(sentence));
              ttsPromises.push(
                this.synthesizeSentenceToChunks(
                  sentence,
                  lang,
                  agentId,
                  config,
                  provider,
                  ttsPromises.length,
                  usage,
                  stopSpeaking,
                ),
              );
              notifyYielder();
            }
          }
        }
        const remaining = sentenceBuffer.flush();
        if (remaining) {
          displayTexts.push(displayText.next(remaining));
          ttsPromises.push(
            this.synthesizeSentenceToChunks(
              remaining,
              lang,
              agentId,
              config,
              provider,
              ttsPromises.length,
              usage,
              stopSpeaking,
            ),
          );
          notifyYielder();
        }
      } catch (err) {
        llmConsumerError = err;
      } finally {
        llmConsumerDone = true;
        notifyYielder();
      }
    })();

    let yielded = 0;
    let successCount = 0;
    while (true) {
      if (yielded < ttsPromises.length) {
        const chunks = await ttsPromises[yielded]!;
        const display = displayTexts[yielded];
        yielded++;
        let sentenceSucceeded = false;
        for (const c of chunks) {
          if (c.type === "audio" && c.isFinalChunk) sentenceSucceeded = true;
          // Swap the trimmed sentence for the separator-preserving display text.
          yield c.type === "audio" && c.text && display
            ? { ...c, text: display }
            : c;
        }
        if (sentenceSucceeded) successCount++;
      } else if (llmConsumerDone) {
        break;
      } else {
        await waitForNewPromise();
      }
    }

    await llmConsumer;
    if (llmConsumerError) throw llmConsumerError;

    yield { type: "end", fullText, totalSentences: successCount };
  }

  /**
   * Adapter: collect a `synthesizeSentenceWithFallback` generator's yields
   * into an array so the parent can run it as a Promise (for parallel
   * scheduling). The existing generator yields 0-1 chunks per call.
   */
  private async synthesizeSentenceToChunks(
    sentence: string,
    language: SupportedLanguage,
    agentId: string,
    config: VoiceConfigDto,
    primaryProvider: VoiceProvider,
    sentenceIndex: number,
    usage: VoiceUsageScope | undefined,
    stopSpeaking: AbortSignal | undefined,
  ): Promise<VoiceStreamChunk[]> {
    const out: VoiceStreamChunk[] = [];
    for await (const chunk of this.synthesizeSentenceWithFallback(
      sentence,
      language,
      agentId,
      config,
      primaryProvider,
      sentenceIndex,
      usage,
      stopSpeaking,
    )) {
      out.push(chunk);
    }
    return out;
  }

  private async *synthesizeSentenceWithFallback(
    sentence: string,
    language: SupportedLanguage,
    agentId: string,
    config: VoiceConfigDto,
    primaryProvider: VoiceProvider,
    sentenceIndex: number,
    usage: VoiceUsageScope | undefined,
    stopSpeaking: AbortSignal | undefined,
  ): AsyncGenerator<VoiceStreamChunk, boolean> {
    // Strip emoji/symbols before TTS (Sarvam rejects text with no language
    // characters); keep the ORIGINAL `sentence` for the display `text` field so
    // the chat still shows emojis. If nothing speakable remains (an emoji-only
    // chunk), emit a text-only chunk and skip synthesis — no error banner.
    // A sentence formed after the visitor left is text-only the same way.
    const speak = toSpeakableText(sentence);
    if (!hasSpeakableContent(speak) || stopSpeaking?.aborted) {
      yield {
        type: "audio",
        sentenceIndex,
        subChunkIndex: 0,
        isFinalChunk: true,
        text: sentence,
        audio: "",
        audioFormat: "audio/mp3",
        audioDurationMs: null,
        ttsLatencyMs: 0,
        ttsProtocol: "http",
      };
      return true;
    }

    const request: TTSRequest = {
      text: speak,
      language,
      agentId,
      voiceId: config.ttsVoiceId,
      speed: config.ttsSpeed,
      usage,
    };

    // Try primary provider. When `voiceConfig.ttsStreaming` is true AND the
    // provider implements `synthesizeStream()`, we forward each WebSocket
    // chunk to the client as its own `audio` event (with subChunkIndex). This
    // is what unlocks the real perceptual win: first audio starts playing in
    // ~600ms instead of ~1600ms because we don't wait for the full sentence
    // to render before sending bytes to the client.
    //
    // Otherwise (or on fallback) we use batch HTTP which emits one chunk per
    // sentence with subChunkIndex=0, isFinalChunk=true.
    // Track whether the primary path emitted any audio to the client. Hoisted
    // above the try/catch so the catch block can branch on it (see double-play
    // note below).
    let primaryFirstYielded = false;
    try {
      const useStreaming = config.ttsStreaming === true;
      for await (const chunk of this.synthesizeWithProvider(
        request,
        primaryProvider,
        sentence,
        sentenceIndex,
        useStreaming,
      )) {
        yield chunk.type === "audio"
          ? { ...chunk, ttsProvider: primaryProvider.name }
          : chunk;
        primaryFirstYielded = true;
      }
      return primaryFirstYielded;
    } catch (err) {
      // CRITICAL: if the primary already yielded any chunks before failing,
      // the client has ALREADY queued / played that partial audio. Falling
      // back to another provider would re-synthesise the FULL sentence and
      // the client would play it on top — user hears the same sentence
      // twice (the EL→Sarvam double-play bug). Accept the truncation and
      // skip the fallback; the user gets a slightly cut-off sentence but
      // not a duplicate one.
      if (primaryFirstYielded) {
        this.log.warn(
          "synthesizeSentenceWithFallback",
          "primary TTS mid-stream failure after partial audio — skipping fallback to avoid double-play",
          {
            provider: primaryProvider.name,
            sentenceIndex,
            error: err instanceof Error ? err.message : "unknown",
          },
        );
        return true;
      }

      this.log.warn(
        "synthesizeSentenceWithFallback",
        "primary TTS failed — trying fallback providers",
        {
          provider: primaryProvider.name,
          sentenceIndex,
          streaming: config.ttsStreaming === true,
          error: err instanceof Error ? err.message : "unknown",
        },
      );

      // Try fallback providers ONLY when nothing was emitted to the client.
      // ALWAYS use batch HTTP for fallback — if the streaming path failed
      // on the primary, the goal is "get audio out at all", not "fast".
      //
      // CRITICAL: the agent's configured voiceId belongs to the PRIMARY
      // provider (e.g. Sarvam speaker "aayan"). A different fallback provider
      // does NOT recognise it and rejects the request (ElevenLabs → 404 "voice
      // not found", Sarvam → 400 "invalid speaker"), which made the fallback
      // useless. Drop the voiceId so each fallback provider uses its own default
      // voice — a different-sounding voice beats a silent sentence.
      const fallbackRequest: TTSRequest = { ...request, voiceId: undefined };
      const fallbackOrder = ["elevenlabs", "sarvam"];
      for (const providerName of fallbackOrder) {
        if (providerName === primaryProvider.name) continue;
        const fallbackProvider = this.ttsProviders.get(providerName);
        if (!fallbackProvider) continue;

        try {
          this.log.warn(
            "synthesizeSentenceWithFallback",
            "streaming TTS provider fallback",
            {
              from: primaryProvider.name,
              to: providerName,
              sentenceIndex,
            },
          );
          let firstYielded = false;
          for await (const chunk of this.synthesizeWithProvider(
            fallbackRequest,
            fallbackProvider,
            sentence,
            sentenceIndex,
            false, // batch only for fallback
          )) {
            yield chunk.type === "audio"
              ? { ...chunk, ttsProvider: fallbackProvider.name }
              : chunk;
            firstYielded = true;
          }
          if (firstYielded) return true;
        } catch {
          continue;
        }
      }

      // All providers failed — yield error chunk, continue stream
      this.log.error(
        "synthesizeSentenceWithFallback",
        "all TTS providers failed for sentence",
        undefined,
        {
          sentenceIndex,
          sentenceChars: sentence.length,
        },
      );
      yield {
        type: "error",
        errorCode: "TTS_ALL_PROVIDERS_FAILED",
        message: "Voice synthesis unavailable for this sentence",
        sentenceIndex,
      };
      return false;
    }
  }

  /**
   * Synthesise one sentence via either WebSocket streaming (yields multiple
   * audio chunks as the provider renders) or batch HTTP (yields exactly one
   * audio chunk). Both modes emit `VoiceAudioChunk`s with the same shape so
   * downstream code is transport-agnostic.
   *
   * Streaming details:
   *   - Provider yields raw PCM chunks (ElevenLabs pcm_24000, Sarvam wav with
   *     header stripped). Each chunk carries `audioFormat: 'audio/pcm;
   *     rate=<N>'` so the client knows the sample rate without inspection.
   *   - We forward each provider chunk as its own client `audio` event with
   *     `subChunkIndex` 0..N-1 and `isFinalChunk` true on the last one.
   *   - The first chunk carries `wsFirstChunkLatencyMs` (the perceptual TTFA);
   *     the final chunk carries `wsChunkCount` + `wsTotalBytes` (analytics).
   *   - `ttsLatencyMs` on each chunk = time from request start to THAT chunk.
   */
  private async *synthesizeWithProvider(
    request: TTSRequest,
    provider: VoiceProvider,
    sentence: string,
    sentenceIndex: number,
    useStreaming: boolean,
  ): AsyncGenerator<VoiceStreamChunk> {
    const ttsStart = Date.now();

    // ElevenLabs' WebSocket stream-input endpoint drops connections
    // mid-stream with close code 1006 (no proper close frame) — a known
    // instability with open issues against livekit/agents and pipecat. The
    // result for users is partial / spliced audio: first sentence cut to a
    // fraction of a word, second sentence cuts in unexpectedly.
    //
    // Until ElevenLabs ships a more reliable streaming endpoint (their newer
    // multi-stream-input is an option later), force EL down the batch HTTP
    // path even when ttsStreaming is enabled at the agent level. The
    // outer sentence-level streaming still works (one HTTP call per sentence,
    // chunks delivered as each sentence completes) — same behaviour as
    // develop. Only WITHIN-sentence WS streaming is disabled for EL.
    //
    // The agent editor UI also hides the ttsStreaming toggle when EL is
    // selected; this gate is defense-in-depth for agents that already had
    // the flag enabled before the UI fix lands.
    //
    // Sarvam WS is stable and continues to use the streaming path normally.
    const providerStreamingDisabled = provider.name === "elevenlabs";
    const effectiveStreaming = useStreaming && !providerStreamingDisabled;

    if (effectiveStreaming && typeof provider.synthesizeStream === "function") {
      // Yield each chunk to the client AS IT ARRIVES — no look-ahead buffering.
      // Pattern mirrors pipecat's Sarvam TTS implementation (reactive, not
      // predictive) — see reference-server.pipecat.ai/.../sarvam/tts.html. The
      // previous look-ahead held chunk N hostage until chunk N+1 arrived to
      // know which one was "final"; that added ~150-300ms to the perceived
      // time-to-first-audio for nothing. Clients don't actually need
      // `isFinalChunk` to play audio — they consume each chunk independently
      // — so we emit a separate synthetic "audio-final" marker after the loop
      // ends. Per-sentence WS totals also land on that marker chunk.
      let firstChunkLatencyMs: number | null = null;
      let chunkCount = 0;
      let totalBytes = 0;
      // Track the provider's audioFormat from the last chunk so the synthetic
      // final-marker can mirror it. Hard-coding a sample rate here is a footgun
      // — providers differ (Sarvam bulbul:v3 = 24000, ElevenLabs PCM = 24000,
      // Sarvam bulbul:v2 = 22050).
      let lastAudioFormat = "audio/pcm; rate=24000";

      try {
        for await (const chunk of provider.synthesizeStream(request)) {
          if (firstChunkLatencyMs === null) {
            firstChunkLatencyMs = chunk.latencyMs;
          }
          totalBytes += chunk.audio.length;
          lastAudioFormat = chunk.audioFormat;

          const out: VoiceStreamChunk = {
            type: "audio",
            sentenceIndex,
            subChunkIndex: chunkCount,
            // We don't know if this is the last chunk yet — only the provider
            // does. We emit a separate final-marker chunk after the stream
            // ends to settle per-sentence totals.
            isFinalChunk: false,
            text: chunkCount === 0 ? sentence : "",
            audio: chunk.audio.toString("base64"),
            audioFormat: chunk.audioFormat,
            audioDurationMs: null,
            ttsLatencyMs: chunk.latencyMs,
            ttsProtocol: "websocket",
            ...(chunkCount === 0
              ? { wsFirstChunkLatencyMs: firstChunkLatencyMs }
              : {}),
          };
          chunkCount += 1;
          yield out;
        }

        // Final marker — empty audio, signals "this sentence is done" so the
        // outer voice controller can stamp per-sentence aggregate metrics
        // (totalSentences increments, wsChunkCount + wsTotalBytes attach).
        // Empty-audio chunks are a no-op on the client's playback queue.
        yield {
          type: "audio",
          sentenceIndex,
          subChunkIndex: chunkCount,
          isFinalChunk: true,
          text: "",
          audio: "",
          audioFormat: lastAudioFormat,
          audioDurationMs: null,
          ttsLatencyMs: Date.now() - ttsStart,
          ttsProtocol: "websocket",
          wsChunkCount: chunkCount,
          wsTotalBytes: totalBytes,
        };
      } catch (err) {
        // Re-throw so the outer try/catch falls back to batch on another
        // provider (only if no chunks were yielded — see the double-play
        // guard in synthesizeSentenceWithFallback). Log first so ops can
        // spot WS failures.
        this.log.warn(
          "synthesizeWithProvider",
          "WS synthesizeStream threw — will fall back to batch",
          {
            provider: provider.name,
            chunkCount,
            error: err instanceof Error ? err.message : "unknown",
          },
        );
        throw err;
      }
      return;
    }

    // Batch HTTP path (legacy + fallback). Single chunk per sentence.
    const ttsResult = await provider.synthesize(request);
    const ttsLatencyMs = Date.now() - ttsStart;
    yield {
      type: "audio",
      sentenceIndex,
      subChunkIndex: 0,
      isFinalChunk: true,
      text: sentence,
      audio: ttsResult.audio.toString("base64"),
      audioFormat: ttsResult.audioFormat,
      audioDurationMs: ttsResult.durationMs ?? null,
      ttsLatencyMs,
      ttsProtocol: "http",
    };
  }

  private resolveTTSProvider(
    config: VoiceConfigDto,
    language: SupportedLanguage,
  ): VoiceProvider {
    // Priority 1: Agent override
    if (config.ttsProvider) {
      const override = this.ttsProviders.get(config.ttsProvider);
      if (override) return override;
      this.log.warn(
        "resolveTTSProvider",
        "TTS override provider not found — falling back to language-based routing",
        {
          override: config.ttsProvider,
        },
      );
    }

    // Priority 2: Language-based routing
    if (this.INDIAN_LANGUAGES.has(language)) {
      const sarvam = this.ttsProviders.get("sarvam");
      if (sarvam) return sarvam;
    }

    // Priority 3: Default → ElevenLabs
    const elevenlabs = this.ttsProviders.get("elevenlabs");
    if (elevenlabs) return elevenlabs;

    // Last resort: first available TTS provider
    const firstProvider = this.ttsProviders.values().next().value;
    if (!firstProvider) {
      throw new BadGatewayException("No TTS providers available");
    }
    return firstProvider;
  }

  private async ttsFallback(
    request: TTSRequest,
    failedProviderName: string,
    originalError: Error,
  ): Promise<TTSResponse> {
    // The configured voiceId belongs to the failed (primary) provider; a
    // different fallback provider won't recognise it (ElevenLabs → 404, Sarvam
    // → 400). Strip it so each fallback uses its own default voice.
    const fallbackRequest: TTSRequest = { ...request, voiceId: undefined };
    const fallbackOrder = ["sarvam", "elevenlabs"];

    for (const providerName of fallbackOrder) {
      if (providerName === failedProviderName) continue;
      const provider = this.ttsProviders.get(providerName);
      if (!provider) continue;

      try {
        this.log.warn("ttsFallback", "attempting TTS provider fallback", {
          from: failedProviderName,
          to: providerName,
          reason: originalError.message,
        });
        return await provider.synthesize(fallbackRequest);
      } catch (e) {
        if (
          e instanceof UnsupportedLanguageError ||
          e instanceof VoiceProviderError
        ) {
          continue;
        }
        throw e;
      }
    }

    this.log.error(
      "ttsFallback",
      "no TTS provider supports language",
      undefined,
      {
        language: request.language,
        failedProvider: failedProviderName,
      },
    );
    throw new BadGatewayException(
      `No TTS provider supports language: ${request.language}`,
    );
  }

  async getVoiceConfig(agentId: string): Promise<VoiceConfigDto> {
    const now = Date.now();
    const cached = this.voiceConfigCache.get(agentId);
    if (cached && cached.expiresAt > now) return cached.config;

    try {
      const agent = await this.prisma.agent.findUnique({
        where: { id: agentId },
        select: { voiceEnabled: true, voiceConfig: true },
      });

      if (!agent || !agent.voiceEnabled || !agent.voiceConfig) {
        this.cacheConfig(agentId, DEFAULT_VOICE_CONFIG);
        return DEFAULT_VOICE_CONFIG;
      }

      const config = voiceConfigSchema.parse(agent.voiceConfig);
      this.cacheConfig(agentId, config);
      return config;
    } catch (error) {
      this.log.warn(
        "getVoiceConfig",
        "failed to load voice config — using defaults",
        {
          agentId,
          error: error instanceof Error ? error.message : "unknown error",
        },
      );
      // Don't cache transient errors — let next request retry
      return DEFAULT_VOICE_CONFIG;
    }
  }

  private cacheConfig(agentId: string, config: VoiceConfigDto): void {
    this.voiceConfigCache.set(agentId, {
      config,
      expiresAt: Date.now() + VOICE_CONFIG_CACHE_TTL_MS,
    });
  }

  clearVoiceConfigCache(): void {
    this.voiceConfigCache.clear();
  }

  async listAllVoices(): Promise<ProviderVoiceList[]> {
    const now = Date.now();
    if (this.voiceListCache && this.voiceListCache.expiresAt > now) {
      return this.voiceListCache.data;
    }
    if (this.voiceListInflight) return this.voiceListInflight;

    this.voiceListInflight = this.fetchAllVoices().finally(() => {
      this.voiceListInflight = null;
    });
    return this.voiceListInflight;
  }

  private async fetchAllVoices(): Promise<ProviderVoiceList[]> {
    const tasks = Array.from(this.ttsProviders.entries())
      .filter(([, provider]) => typeof provider.listVoices === "function")
      .map(async ([name, provider]): Promise<ProviderVoiceList> => {
        try {
          const voices = await provider.listVoices!();
          return { provider: name, voices };
        } catch (error) {
          this.log.warn(
            "fetchAllVoices",
            "failed to list voices from provider — returning empty",
            {
              provider: name,
              error: error instanceof Error ? error.message : "unknown error",
            },
          );
          return { provider: name, voices: [] };
        }
      });

    const results = await Promise.all(tasks);
    this.voiceListCache = {
      data: results,
      expiresAt: Date.now() + VOICE_LIST_CACHE_TTL_MS,
    };
    return results;
  }

  clearVoiceListCache(): void {
    this.voiceListCache = null;
  }

  async previewVoice(
    provider: string,
    voiceId: string,
    language?: SupportedLanguage,
  ): Promise<VoicePreviewResult> {
    const lang: SupportedLanguage = language ?? "en";
    const cacheKey = `${provider}:${voiceId}:${lang}`;

    const now = Date.now();
    const cached = this.voicePreviewCache.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.result;

    const ttsProvider = this.ttsProviders.get(provider);
    if (!ttsProvider) {
      throw new BadRequestException(`Unknown TTS provider: "${provider}"`);
    }

    // Look up the voice's display name from the cached catalog so the preview can introduce
    // itself ("Hello, my name is X..."). Falls back to a generic line when not in the catalog.
    let voiceName: string | undefined;
    try {
      const catalog = await this.listAllVoices();
      voiceName = catalog
        .find((p) => p.provider === provider)
        ?.voices.find((v) => v.id === voiceId)?.name;
    } catch {
      // listAllVoices already swallows individual provider errors; treat unknown failures
      // as "no name available" rather than blocking the preview.
    }

    const sample = renderPreviewSample(lang, voiceName);

    // Provider impls don't use agentId; placeholder satisfies the typed TTSRequest contract
    // without going through the agent-config lookup path used by VoiceService.synthesize().
    // Prefer synthesizePreview() — it returns WAV (no MP3 priming silence, no first-word
    // clipping). Fall back to synthesize() (MP3) if a provider doesn't implement it; the
    // frontend's findLeadingSilence heuristic will still mostly mask the clipping.
    const ttsRequest: TTSRequest = {
      text: sample,
      language: lang,
      voiceId,
      speed: 1.0,
      agentId: PREVIEW_AGENT_ID,
      // Editor previews are platform cost, not tied to a client.
      usage: {
        channel: "DASHBOARD",
        feature: "VOICE_PREVIEW",
        organizationId: null,
        agentId: null,
      },
    };
    const ttsResult = ttsProvider.synthesizePreview
      ? await ttsProvider.synthesizePreview(ttsRequest)
      : await ttsProvider.synthesize(ttsRequest);

    const result: VoicePreviewResult = {
      audio: ttsResult.audio,
      audioFormat: ttsResult.audioFormat,
    };
    this.voicePreviewCache.set(cacheKey, {
      result,
      expiresAt: now + VOICE_PREVIEW_CACHE_TTL_MS,
    });
    return result;
  }

  clearVoicePreviewCache(): void {
    this.voicePreviewCache.clear();
  }
}
