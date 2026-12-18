import { validateRelationshipUpdates } from './relationship-policy.js';

export const VALID_BUBBLE_TYPES = new Set(['speech', 'thought', 'narration', 'sfx']);
const MIN_BOX_SPAN = 4; // in 0..1000 normalized units
const MIN_BOX_AREA = 30;

/**
 * Extracts raw JSON string by stripping ONLY outer markdown fences without
 * altering any dialogue content inside strings.
 */
export function extractJsonText(rawText) {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  // Match outer ```json ... ``` or ``` ... ``` fence only when wrapping the whole reply.
  const fenced = trimmed.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i);
  if (fenced) {
    return fenced[1].trim();
  }
  return trimmed;
}

export function validateBox(box) {
  if (!Array.isArray(box) || box.length !== 4) return null;
  const nums = box.map((v) => Number(v));
  if (nums.some((n) => !Number.isFinite(n))) return null;

  const ymin = Math.max(0, Math.min(1000, Math.round(nums[0])));
  const xmin = Math.max(0, Math.min(1000, Math.round(nums[1])));
  const ymax = Math.max(0, Math.min(1000, Math.round(nums[2])));
  const xmax = Math.max(0, Math.min(1000, Math.round(nums[3])));

  const h = ymax - ymin;
  const w = xmax - xmin;
  if (h < MIN_BOX_SPAN || w < MIN_BOX_SPAN || h * w < MIN_BOX_AREA) {
    return null;
  }
  return [ymin, xmin, ymax, xmax];
}

function normalizeId(value) {
  if (typeof value !== 'string') return 'unknown';
  const cleaned = value.trim();
  return cleaned || 'unknown';
}

function clampConfidence(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0.5;
  return Math.max(0, Math.min(1, Math.round(n * 100) / 100));
}

function isBoxInsideOrNear(inner, outer, tolerance = 45) {
  if (!inner || !outer) return false;
  return (
    inner[0] >= outer[0] - tolerance &&
    inner[1] >= outer[1] - tolerance &&
    inner[2] <= outer[2] + tolerance &&
    inner[3] <= outer[3] + tolerance
  );
}

/**
 * Geometric reading order sorter (Manga RTL vs Webtoon/Comic LTR).
 * Groups items into horizontal visual bands when they share vertical overlap,
 * then orders right-to-left (rtl) or left-to-right (ltr) within each band.
 */
export function sortReadingOrder(bubbles, direction = 'rtl') {
  if (!Array.isArray(bubbles) || bubbles.length <= 1) {
    return Array.isArray(bubbles) ? [...bubbles] : [];
  }

  const annotated = bubbles.map((b, idx) => {
    const ref = b.bubble_box || b.text_box || [0, 0, 10, 10];
    return {
      item: b,
      idx,
      ymin: ref[0],
      xmin: ref[1],
      ymax: ref[2],
      xmax: ref[3],
      cy: (ref[0] + ref[2]) / 2,
      cx: (ref[1] + ref[3]) / 2,
      h: Math.max(1, ref[2] - ref[0])
    };
  });

  // Sort roughly top-to-bottom first, then cluster into horizontal rows/bands.
  annotated.sort((a, b) => a.ymin - b.ymin || (direction === 'rtl' ? b.xmax - a.xmax : a.xmin - b.xmin));

  const bands = [];
  for (const node of annotated) {
    let placed = false;
    for (const band of bands) {
      // Overlap if vertical center lies within band span with small margin
      const overlap = Math.min(band.ymax, node.ymax) - Math.max(band.ymin, node.ymin);
      const minH = Math.min(band.avgH, node.h);
      if (overlap > minH * 0.35) {
        band.nodes.push(node);
        band.ymin = Math.min(band.ymin, node.ymin);
        band.ymax = Math.max(band.ymax, node.ymax);
        band.avgH = (band.avgH * (band.nodes.length - 1) + node.h) / band.nodes.length;
        placed = true;
        break;
      }
    }
    if (!placed) {
      bands.push({
        ymin: node.ymin,
        ymax: node.ymax,
        avgH: node.h,
        nodes: [node]
      });
    }
  }

  bands.sort((a, b) => a.ymin - b.ymin);
  const result = [];
  for (const band of bands) {
    band.nodes.sort((a, b) => {
      if (direction === 'rtl') {
        return b.cx - a.cx || a.cy - b.cy;
      }
      return a.cx - b.cx || a.cy - b.cy;
    });
    for (const node of band.nodes) {
      result.push(node.item);
    }
  }
  return result.map((b, i) => ({ ...b, order: i + 1 }));
}

function extractDeclaredPageCharacters(rawMem) {
  const characters = [];
  if (!rawMem || typeof rawMem !== 'object' || Array.isArray(rawMem)) {
    return characters;
  }
  if (Array.isArray(rawMem.characters)) {
    for (const ch of rawMem.characters) {
      if (!ch || typeof ch !== 'object') continue;
      const id = normalizeId(ch.id);
      const name = typeof ch.name === 'string' ? ch.name.trim() : '';
      if (id === 'unknown' || !name) continue;
      const aliases = Array.isArray(ch.aliases)
        ? [...new Set(ch.aliases.filter((a) => typeof a === 'string' && a.trim()).map((a) => a.trim()))]
        : [];
      const role = typeof ch.role === 'string' && ch.role.trim() ? ch.role.trim() : '';
      const facts = Array.isArray(ch.facts)
        ? [...new Set(ch.facts.filter((f) => typeof f === 'string' && f.trim()).map((f) => f.trim()))]
        : [];
      // App manages `locked` exclusively — never accept `locked` from model output.
      characters.push({
        id,
        name,
        aliases,
        ...(role ? { role } : {}),
        ...(facts.length > 0 ? { facts } : {})
      });
    }
  }
  return characters;
}

/**
 * Re-validates speakerId/listenerId, lock violations, and relationship proposals
 * against the full set of merged page bubbles (e.g. after slice merge).
 */
export function revalidateMergedPage({
  bubbles = [],
  memoryUpdate = null,
  seriesMemory = null,
  existingRelationships = null,
  knownCharacterIds = [],
  timelinePoint = null,
  isRepair = false
} = {}) {
  const preKnownSet = new Set(Array.isArray(knownCharacterIds) ? knownCharacterIds : []);
  for (const ch of seriesMemory?.characters || []) {
    if (ch?.id && ch.id !== 'unknown') preKnownSet.add(ch.id);
  }

  const declaredChars = extractDeclaredPageCharacters(memoryUpdate);
  const validCharIds = new Set(preKnownSet);
  for (const ch of declaredChars) {
    validCharIds.add(ch.id);
  }

  // Empty validCharIds NEVER permits arbitrary hallucinated IDs
  const normalizedBubbles = (Array.isArray(bubbles) ? bubbles : []).map((b) => {
    if (!b || typeof b !== 'object') return b;
    const rawSpeaker = normalizeId(b.speakerId);
    const rawListener = normalizeId(b.listenerId);
    const speakerId = rawSpeaker !== 'unknown' && validCharIds.has(rawSpeaker) ? rawSpeaker : 'unknown';
    const listenerId = rawListener !== 'unknown' && validCharIds.has(rawListener) ? rawListener : 'unknown';
    if (speakerId === b.speakerId && listenerId === b.listenerId) return b;
    return { ...b, speakerId, listenerId };
  });

  const policy = validateRelationshipUpdates({
    bubbles: normalizedBubbles,
    memoryUpdate,
    seriesMemory,
    existingRelationships,
    knownCharacterIds: [...preKnownSet],
    timelinePoint,
    isRepair
  });

  return {
    bubbles: policy.bubbles,
    memoryUpdate: policy.sanitizedMemoryUpdate,
    relationshipPolicy: {
      sceneOnly: policy.sceneOnly,
      verifiedEvents: policy.verifiedEvents,
      rejected: policy.rejected,
      lockedViolations: policy.lockedViolations
    }
  };
}

/**
 * Strictly validates Vision LLM JSON output against the ComicLens contract.
 * Never treats truncated/malformed JSON as an empty page.
 */
export function parseTranslationResponse(
  rawText,
  {
    direction = 'rtl',
    knownCharacterIds = [],
    requireTranslation = true,
    seriesMemory = null,
    existingRelationships = null,
    timelinePoint = null,
    isRepair = false
  } = {}
) {
  const jsonText = extractJsonText(rawText);
  if (!jsonText) {
    return {
      ok: false,
      errorCode: 'EMPTY_RESPONSE',
      errorMessage: 'Phản hồi từ AI rỗng.'
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    return {
      ok: false,
      errorCode: 'INVALID_JSON',
      errorMessage: `JSON từ AI không hợp lệ hoặc bị cắt cụt: ${err.message}`
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      errorCode: 'INVALID_SCHEMA',
      errorMessage: 'Phản hồi JSON phải là object.'
    };
  }

  if (!Array.isArray(parsed.bubbles)) {
    return {
      ok: false,
      errorCode: 'MISSING_BUBBLES',
      errorMessage: 'Thiếu mảng bubbles trong phản hồi AI.'
    };
  }

  const preKnownSet = new Set(Array.isArray(knownCharacterIds) ? knownCharacterIds : []);
  for (const ch of seriesMemory?.characters || []) {
    if (ch?.id && ch.id !== 'unknown') preKnownSet.add(ch.id);
  }
  const declaredChars = extractDeclaredPageCharacters(parsed.memory_update);
  const validCharIds = new Set(preKnownSet);
  for (const ch of declaredChars) {
    validCharIds.add(ch.id);
  }

  const issues = [];
  const validBubbles = [];
  const missingRetryCandidates = [];

  for (let i = 0; i < parsed.bubbles.length; i++) {
    const raw = parsed.bubbles[i];
    if (!raw || typeof raw !== 'object') {
      issues.push({ index: i, code: 'INVALID_ITEM', message: 'Phần tử bubble không hợp lệ.' });
      continue;
    }

    const type = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : '';
    if (!VALID_BUBBLE_TYPES.has(type)) {
      issues.push({ index: i, code: 'INVALID_TYPE', message: `Loại thoại không hợp lệ: ${raw.type}` });
      continue;
    }

    const rawTextBox = validateBox(raw.text_box);
    const rawBubbleBox = raw.bubble_box === null ? null : validateBox(raw.bubble_box);

    if (!rawTextBox && !rawBubbleBox) {
      issues.push({ index: i, code: 'INVALID_BOX', message: 'Cả text_box và bubble_box đều sai.' });
      continue;
    }

    // If only one box is valid, force Callout mode (per plan section 3).
    let text_box = rawTextBox;
    let bubble_box = rawBubbleBox;
    let forceCallout = false;

    if (!text_box && bubble_box) {
      text_box = [...bubble_box];
      forceCallout = true;
      issues.push({ index: i, code: 'FALLBACK_CALLOUT', message: 'Thiếu text_box hợp lệ, chuyển sang Callout.' });
    } else if (text_box && !bubble_box) {
      forceCallout = true;
    } else if (text_box && bubble_box && !isBoxInsideOrNear(text_box, bubble_box)) {
      forceCallout = true;
      issues.push({ index: i, code: 'MISALIGNED_BOX', message: 'text_box lệch khỏi bubble_box, chuyển sang Callout.' });
    }

    const original = typeof raw.original === 'string' ? raw.original : '';
    const translation = typeof raw.translation === 'string' ? raw.translation : '';
    const emotion = typeof raw.emotion === 'string' && raw.emotion.trim() ? raw.emotion.trim() : 'neutral';
    const rawSpeaker = normalizeId(raw.speakerId);
    const rawListener = normalizeId(raw.listenerId);
    // Strict ID check: empty validCharIds never permits arbitrary hallucinated IDs
    const speakerId = rawSpeaker !== 'unknown' && validCharIds.has(rawSpeaker) ? rawSpeaker : 'unknown';
    const listenerId = rawListener !== 'unknown' && validCharIds.has(rawListener) ? rawListener : 'unknown';

    if (requireTranslation && !translation.trim()) {
      issues.push({ index: i, code: 'EMPTY_TRANSLATION', message: 'Thiếu câu dịch.' });
      missingRetryCandidates.push({
        index: null,
        box: bubble_box || text_box,
        reason: 'EMPTY_TRANSLATION',
        template: {
          bubble_box,
          text_box,
          type,
          emotion,
          speakerId,
          listenerId,
          original,
          forceCallout
        }
      });
      continue;
    }

    const confidence = clampConfidence(raw.confidence);
    const orderNum = Number.isInteger(raw.order) && raw.order > 0 ? raw.order : null;

    const item = {
      order: orderNum ?? i + 1,
      _hasExplicitOrder: orderNum !== null,
      _lowConfidence: confidence < 0.55,
      bubble_box,
      text_box,
      type,
      emotion,
      speakerId,
      listenerId,
      confidence,
      original,
      translation,
      forceCallout
    };

    validBubbles.push(item);
  }

  // Never coerce a response with detected bubbles whose boxes/fields are all invalid into an empty page.
  if (parsed.bubbles.length > 0 && validBubbles.length === 0) {
    return {
      ok: false,
      errorCode: 'ALL_BUBBLES_INVALID',
      errorMessage: 'Tất cả khung thoại từ AI đều không hợp lệ (tọa độ hoặc định dạng sai).',
      issues
    };
  }

  // Respect explicit monotonic AI order if every bubble has valid distinct orders; otherwise sort geometrically.
  const allExplicit =
    validBubbles.length > 0 &&
    validBubbles.every((b) => b._hasExplicitOrder) &&
    new Set(validBubbles.map((b) => b.order)).size === validBubbles.length;

  let ordered;
  if (allExplicit) {
    ordered = [...validBubbles].sort((a, b) => a.order - b.order).map((b, i) => ({ ...b, order: i + 1 }));
  } else {
    ordered = sortReadingOrder(validBubbles, direction);
  }

  // Build retryCandidates AFTER sorting so LOW_CONFIDENCE indices always match final `bubbles[]` positions.
  const retryCandidates = [...missingRetryCandidates];
  const cleaned = ordered.map(({ _hasExplicitOrder, _lowConfidence, ...rest }, idx) => {
    if (_lowConfidence) {
      retryCandidates.push({
        index: idx,
        box: rest.bubble_box || rest.text_box,
        reason: 'LOW_CONFIDENCE'
      });
    }
    return rest;
  });

  // Validate & filter relationships + detect lock violations via relationship-policy.js
  const policy = validateRelationshipUpdates({
    bubbles: cleaned,
    memoryUpdate: parsed.memory_update,
    seriesMemory,
    existingRelationships,
    knownCharacterIds: [...preKnownSet],
    timelinePoint,
    isRepair
  });

  return {
    ok: true,
    bubbles: policy.bubbles,
    memoryUpdate: policy.sanitizedMemoryUpdate,
    relationshipPolicy: {
      sceneOnly: policy.sceneOnly,
      verifiedEvents: policy.verifiedEvents,
      rejected: policy.rejected,
      lockedViolations: policy.lockedViolations
    },
    sceneHint: typeof parsed.scene_hint === 'string' ? parsed.scene_hint.trim() : '',
    issues,
    retryCandidates
  };
}
