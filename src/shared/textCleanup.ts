// Shared deduplication, streaming-transcript merge, and speech/context hygiene helpers
// used across both backend (/src/server/ai.ts, /server.ts) and frontend (/src/App.tsx).

// Common natural Bangla reduplicatives (dwirukti) that MUST NOT be stripped as stutters.
const INTENTIONAL_SINGLE_WORD_REPEATS = new Set([
  'ধীরে',
  'আস্তে',
  'একটু',
  'মাঝে',
  'সাথে',
  'কখনো',
  'বার',
  'ছোট',
  'বড়',
  'বড়',
  'ভালো',
  'ভাল',
  'নতুন',
  'পুরনো',
  'লাল',
  'কালো',
  'সাদা',
  'সবুজ',
  'নীল',
  'গরম',
  'ঠান্ডা',
  'বেশি',
  'কম',
  'ঘন',
  'অনেক',
  'কেউ',
  'কিছু',
  'very',
  'ha',
  'haha',
  'wait',
  'no',
  'yes',
  'bye',
  'knock',
]);

function normalizeCompare(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`*_~#>.,!?;:।'"“”‘’()[\]{}—–-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Safely merges a streaming ASR or model transcript chunk into accumulated text,
 * eliminating duplicate re-emitted prefixes/chunks and overlapping word tails.
 */
export function mergeStreamingTranscript(existing: string, incoming: string): string {
  const prev = existing.replace(/\s+/g, ' ').trim();
  const next = incoming.replace(/\s+/g, ' ').trim();
  if (!next) return prev;
  if (!prev) return next;

  const prevLower = prev.toLowerCase();
  const nextLower = next.toLowerCase();

  // Exact duplicate or incoming is already a trailing substring of prev
  if (prevLower === nextLower || prevLower.endsWith(nextLower)) {
    return prev;
  }
  // Incoming is a cumulative replacement containing the entire previous buffer
  if (nextLower.startsWith(prevLower)) {
    return next;
  }

  // Check exact trailing/leading character overlap (>= 4 chars) to merge overlapping chunks cleanly
  const maxCharOverlap = Math.min(prev.length, next.length, 160);
  for (let len = maxCharOverlap; len >= 4; len--) {
    const prevTail = prevLower.slice(prev.length - len);
    const nextHead = nextLower.slice(0, len);
    if (prevTail === nextHead) {
      return `${prev}${next.slice(len)}`.replace(/\s+/g, ' ').trim();
    }
  }

  // Word-level overlap check (e.g. "আমি আজ" + "আজ কাজ করছি")
  const prevWords = prev.split(' ');
  const nextWords = next.split(' ');
  const maxWordOverlap = Math.min(prevWords.length, nextWords.length, 12);
  for (let k = maxWordOverlap; k >= 2; k--) {
    const tail = prevWords.slice(-k).join(' ').toLowerCase();
    const head = nextWords.slice(0, k).join(' ').toLowerCase();
    if (tail === head) {
      return [...prevWords, ...nextWords.slice(k)].join(' ').trim();
    }
  }

  // Avoid double-inserting a single trailing word (e.g. "hello" + "hello world")
  const lastWord = prevWords[prevWords.length - 1]?.toLowerCase() ?? '';
  const firstWord = nextWords[0]?.toLowerCase() ?? '';
  if (
    lastWord &&
    lastWord === firstWord &&
    lastWord.length >= 2 &&
    !INTENTIONAL_SINGLE_WORD_REPEATS.has(lastWord)
  ) {
    return [...prevWords, ...nextWords.slice(1)].join(' ').trim();
  }

  // For normal Gemini Live incremental word chunks, ensure clean single space separation.
  // If chunk starts with punctuation (including Bangla danda ।), attach without a space.
  if (/^[.,!?;:।)\]\}…]/.test(next)) {
    return `${prev}${next}`;
  }
  return `${prev} ${next}`.replace(/\s+/g, ' ').trim();
}

function collapseStutteredPhrases(text: string): string {
  // Collapse immediate 2-to-5 word phrase repetitions (e.g. "I think that I think that")
  let result = text;
  const words = result.split(/\s+/);
  if (words.length >= 4) {
    const out: string[] = [];
    let i = 0;
    while (i < words.length) {
      let skipped = false;
      const maxSpan = Math.min(6, Math.floor((words.length - i) / 2));
      for (let span = maxSpan; span >= 2; span--) {
        const a = words
          .slice(i, i + span)
          .map((w) => normalizeCompare(w))
          .join(' ');
        const b = words
          .slice(i + span, i + span * 2)
          .map((w) => normalizeCompare(w))
          .join(' ');
        if (a && a === b && a.length >= 5) {
          out.push(...words.slice(i, i + span));
          i += span * 2;
          skipped = true;
          break;
        }
      }
      if (!skipped) {
        const cur = words[i];
        const prev = out[out.length - 1];
        const curNorm = normalizeCompare(cur);
        const prevNorm = prev ? normalizeCompare(prev) : '';
        // Collapse accidental single-word stutters like "the the" or "আমি আমি"
        // while preserving legitimate Bangla reduplicatives and short intentional emphasis.
        if (
          prev &&
          curNorm &&
          curNorm === prevNorm &&
          curNorm.length >= 2 &&
          !INTENTIONAL_SINGLE_WORD_REPEATS.has(curNorm) &&
          !/[.,!?;:।]/.test(prev)
        ) {
          i += 1;
          continue;
        }
        out.push(cur);
        i += 1;
      }
    }
    result = out.join(' ');
  }
  return result;
}

function dedupeProseBlock(block: string): string {
  const paragraphs = block.split(/\n{2,}/);
  const keptParagraphs: string[] = [];
  const seenParagraphs = new Set<string>();
  const seenSentences = new Set<string>();

  for (const para of paragraphs) {
    const trimmedPara = para.trim();
    if (!trimmedPara) continue;

    // Keep markdown lists/tables intact line-by-line (only drop exact duplicate lines)
    if (/^([-*+]|\d+\.|>|#|\|)\s/.test(trimmedPara)) {
      const lines = trimmedPara.split('\n');
      const keptLines: string[] = [];
      const seenLineSet = new Set<string>();
      for (const line of lines) {
        const normLine = normalizeCompare(line);
        if (normLine.length >= 16 && seenLineSet.has(normLine)) continue;
        if (normLine.length >= 16) seenLineSet.add(normLine);
        keptLines.push(line);
      }
      keptParagraphs.push(keptLines.join('\n'));
      continue;
    }

    const normPara = normalizeCompare(trimmedPara);
    if (normPara.length >= 20 && seenParagraphs.has(normPara)) {
      continue;
    }
    if (normPara.length >= 20) seenParagraphs.add(normPara);

    // Split on English & Bangla sentence endings while keeping punctuation attached
    const parts = trimmedPara.match(/[^.!?।\n]+[.!?।]*\s*/g) ?? [trimmedPara];
    const keptSentences: string[] = [];

    for (const rawSentence of parts) {
      const sentence = collapseStutteredPhrases(rawSentence.trim());
      if (!sentence) continue;
      const norm = normalizeCompare(sentence);

      // Remove exact duplicate sentences >= 12 normalized chars (avoids stripping short intentional words)
      if (norm.length >= 12 && seenSentences.has(norm)) {
        continue;
      }
      if (norm.length >= 12) {
        seenSentences.add(norm);
      }
      keptSentences.push(sentence);
    }

    if (keptSentences.length > 0) {
      keptParagraphs.push(keptSentences.join(' '));
    }
  }

  return keptParagraphs.join('\n\n').trim();
}

/**
 * Removes accidental duplicate paragraphs, repeated sentences, and stuttered phrases
 * from an assistant response while leaving fenced code blocks untouched.
 */
export function deduplicateResponseText(raw: string): string {
  const input = String(raw || '').trim();
  if (!input) return '';

  const segments = input.split(/(```[\s\S]*?```)/g);
  return segments
    .map((seg, idx) => (idx % 2 === 1 ? seg : dedupeProseBlock(seg)))
    .filter((seg) => seg.length > 0)
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Cleans and deduplicates text right before TTS speech playback.
 */
export function deduplicateForSpeech(raw: string): string {
  const noTags = String(raw || '')
    .replace(/\[\[\s*mood\s*:\s*[a-z_]+\s*\]\]/gi, '')
    .replace(/```[\s\S]*?```/g, ' Code snippet omitted for speech. ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[#*_>`~]/g, '');

  return deduplicateResponseText(noTags).replace(/\s+/g, ' ').trim();
}

/**
 * Detects trivial greetings, acknowledgments, and filler turns where forcing
 * long-term memory recall would only inject irrelevant context.
 */
export function shouldSkipMemorySearch(raw: string): boolean {
  const norm = normalizeCompare(raw);
  if (!norm || norm.length <= 2) return true;

  const trivialExact = new Set([
    'hi',
    'hello',
    'hey',
    'yo',
    'hola',
    'ok',
    'okay',
    'k',
    'sure',
    'thanks',
    'thank you',
    'thx',
    'bye',
    'goodbye',
    'good morning',
    'good afternoon',
    'good evening',
    'good night',
    'yes',
    'no',
    'yeah',
    'yep',
    'nope',
    'cool',
    'nice',
    'great',
    'hmm',
    'uh',
    'হ্যালো',
    'হাই',
    'ওকে',
    'আচ্ছা',
    'ঠিক আছে',
    'ধন্যবাদ',
    'থ্যাংকস',
    'হুম',
    'হ্যাঁ',
    'না',
    'বাই',
    'সুপ্রভাত',
    'শুভ রাত্রি',
    'শুভ সন্ধ্যা',
  ]);
  return trivialExact.has(norm);
}

/**
 * Detects low-confidence or noise-hallucinated speech transcripts.
 */
export function isLowConfidenceTranscript(raw: string): boolean {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return true;

  // Contains no word/letter characters (punctuation/noise symbols only)
  const lettersOnly = trimmed.replace(/[^\p{L}\p{N}]/gu, '');
  if (!lettersOnly) return true;

  // Repeated identical single-syllable hallucination (4+ times)
  const words = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length >= 4) {
    const unique = new Set(words.map((w) => normalizeCompare(w)).filter(Boolean));
    if (unique.size === 1) return true;
  }

  // Known Whisper/STT phantom fillers on background hum
  const norm = normalizeCompare(trimmed);
  if (
    /^(thank you for watching|subtitles by|amara org|please subscribe|music|applause|laughter)$/i.test(
      norm
    )
  ) {
    return true;
  }

  return false;
}

/**
 * Formats relative age of a saved memory so RIN knows whether info is fresh or potentially stale.
 */
export function formatMemoryAge(dateInput: Date | string): string {
  const ms = typeof dateInput === 'string' ? Date.parse(dateInput) : dateInput.getTime();
  if (!Number.isFinite(ms)) return '';
  const diffDays = Math.floor((Date.now() - ms) / (1000 * 60 * 60 * 24));
  if (diffDays <= 1) return 'recent';
  if (diffDays < 30) return `${diffDays}d ago`;
  const months = Math.floor(diffDays / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.floor(months / 12)}y ago`;
}
