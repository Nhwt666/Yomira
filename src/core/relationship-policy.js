// Directional relationship validation, scene-only separation, and user-lock violation detection.
// Spec: docs/ocr-context-rendering-plan.md §6.

export const REASON_CODES = Object.freeze({
  UNKNOWN_SPEAKER: 'UNKNOWN_SPEAKER',
  UNKNOWN_LISTENER: 'UNKNOWN_LISTENER',
  SELF_RELATIONSHIP: 'SELF_RELATIONSHIP',
  INVALID_PRONOUNS: 'INVALID_PRONOUNS',
  UNDECLARED_CHARACTER: 'UNDECLARED_CHARACTER',
  NO_SAME_DIRECTION_EVIDENCE: 'NO_SAME_DIRECTION_EVIDENCE',
  CO_OCCURRENCE_ONLY: 'CO_OCCURRENCE_ONLY',
  LOCKED_RELATIONSHIP_PROTECTED: 'LOCKED_RELATIONSHIP_PROTECTED',
  LOCKED_CHARACTER_PROTECTED: 'LOCKED_CHARACTER_PROTECTED',
  LOCKED_VIOLATION_EVIDENCE: 'LOCKED_VIOLATION_EVIDENCE',
  TEMPORARY_SCENE_EMOTION: 'TEMPORARY_SCENE_EMOTION',
  UNCERTAIN_OR_FLASHBACK: 'UNCERTAIN_OR_FLASHBACK',
  REPAIR_IMAGE_NO_LONG_TERM_MEMORY: 'REPAIR_IMAGE_NO_LONG_TERM_MEMORY',
  DUPLICATE_PROPOSAL: 'DUPLICATE_PROPOSAL'
});

const TEMPORARY_EMOTION_TOKENS = [
  'angry',
  'furious',
  'rage',
  'enraged',
  'mad',
  'hostile',
  'fight',
  'fighting',
  'argue',
  'arguing',
  'quarrel',
  'sarcastic',
  'mocking',
  'ironic',
  'teasing',
  'drunk',
  'flashback',
  'dream',
  'disguise',
  'acting',
  'giận',
  'tức',
  'cãi',
  'mỉa mai',
  'hồi tưởng',
  'giả vờ'
];

const UNCERTAIN_CONTEXT_TOKENS = [
  'flashback',
  'dream',
  'sarcastic',
  'mocking',
  'ironic',
  'speculation',
  'hồi tưởng',
  'mỉa mai',
  'suy đoán',
  'giả định'
];

// Canonical Vietnamese first/second-person pronouns for lock-violation detection (never blind-replaced).
const FIRST_PERSON_PRONOUNS = [
  'tại hạ',
  'bổn tọa',
  'bổn cung',
  'tôi',
  'tớ',
  'mình',
  'tao',
  'ta',
  'anh',
  'em',
  'chị',
  'cháu',
  'con',
  'thiếp',
  'thần',
  'huynh',
  'muội',
  'đệ',
  'tỷ'
];

const SECOND_PERSON_PRONOUNS = [
  'các hạ',
  'bệ hạ',
  'sư huynh',
  'sư muội',
  'cậu',
  'bạn',
  'mày',
  'ngươi',
  'anh',
  'em',
  'chị',
  'cô',
  'chú',
  'bác',
  'cháu',
  'con',
  'ông',
  'bà',
  'ngài',
  'chàng',
  'nàng',
  'huynh',
  'muội',
  'đệ',
  'tỷ'
];

function norm(s) {
  return String(s || '')
    .trim()
    .toLowerCase();
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasVietnameseToken(text, token) {
  const t = norm(token);
  if (!t) return false;
  // Unicode-aware word boundary around Vietnamese letters/digits
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(t)}(?![\\p{L}\\p{N}])`, 'iu');
  return pattern.test(text);
}

/**
 * Strips quoted speech segments ("...", “...”, '...') so pronoun checks do not flag
 * characters quoting someone else.
 */
function stripQuotedSegments(text) {
  return String(text || '')
    .replace(/“[^”]*”/g, ' ')
    .replace(/"[^"]*"/g, ' ')
    .replace(/「[^」]*」/g, ' ')
    .replace(/『[^』]*』/g, ' ');
}

function isTemporaryEmotion(text) {
  const lowered = norm(text);
  if (!lowered) return false;
  return TEMPORARY_EMOTION_TOKENS.some((tok) => lowered.includes(tok));
}

function isUncertainOrFlashback(text) {
  const lowered = norm(text);
  if (!lowered) return false;
  return UNCERTAIN_CONTEXT_TOKENS.some((tok) => lowered.includes(tok));
}

function isValidPronounValue(val) {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 32) return false;
  if (norm(trimmed) === 'unknown') return false;
  return true;
}

/**
 * Detects user-lock violations on bubbles WITHOUT mutating bubble.translation.
 * - Never blind-replaces strings inside quotes, narration, or thoughts.
 * - Flags `lockedViolation` and `needsReview: true` on violating bubbles.
 */
export function checkLockedViolations(bubbles = [], seriesMemory = null) {
  const violations = [];
  if (!Array.isArray(bubbles) || !seriesMemory) {
    return { bubbles: Array.isArray(bubbles) ? bubbles : [], violations };
  }

  const lockedRels = new Map();
  for (const r of seriesMemory.relationships || []) {
    if (r?.locked && r.speakerId && r.listenerId) {
      lockedRels.set(`${r.speakerId}->${r.listenerId}`, r);
    }
  }
  const lockedTerms = (seriesMemory.terms || []).filter((t) => t?.locked && t.source?.trim() && t.target?.trim());
  const lockedChars = (seriesMemory.characters || []).filter((c) => c?.locked && c.name?.trim());

  const checked = bubbles.map((bubble) => {
    if (!bubble || bubble.type === 'sfx') return bubble;
    const translation = typeof bubble.translation === 'string' ? bubble.translation : '';
    const original = typeof bubble.original === 'string' ? bubble.original : '';
    if (!translation.trim()) return bubble;

    const bubbleViolations = [];

    // 1. Check locked directed pronoun pair ONLY on direct speech (not narration/thought)
    if (bubble.type === 'speech' && bubble.speakerId && bubble.listenerId) {
      const locked = lockedRels.get(`${bubble.speakerId}->${bubble.listenerId}`);
      if (locked && locked.self && locked.other) {
        const unquoted = stripQuotedSegments(translation);
        const expectedSelf = norm(locked.self);
        const expectedOther = norm(locked.other);
        const hasExpectedSelf = hasVietnameseToken(unquoted, expectedSelf);
        const hasExpectedOther = hasVietnameseToken(unquoted, expectedOther);

        const conflictingFirst = FIRST_PERSON_PRONOUNS.filter(
          (p) => p !== expectedSelf && p !== expectedOther && hasVietnameseToken(unquoted, p)
        );
        const conflictingSecond = SECOND_PERSON_PRONOUNS.filter(
          (p) => p !== expectedOther && p !== expectedSelf && hasVietnameseToken(unquoted, p)
        );

        // Flag only when translation actively uses a conflicting pronoun while missing the locked one
        const selfConflict = !hasExpectedSelf && conflictingFirst.length > 0;
        const otherConflict = !hasExpectedOther && conflictingSecond.length > 0;

        if (selfConflict || otherConflict) {
          bubbleViolations.push({
            code: 'LOCKED_PRONOUN_VIOLATION',
            speakerId: bubble.speakerId,
            listenerId: bubble.listenerId,
            expected: { self: locked.self, other: locked.other },
            found: [...new Set([...(selfConflict ? conflictingFirst : []), ...(otherConflict ? conflictingSecond : [])])]
          });
        }
      }
    }

    // 2. Check locked terms: if source appears in original, target must appear in translation
    for (const term of lockedTerms) {
      if (original && norm(original).includes(norm(term.source)) && !norm(translation).includes(norm(term.target))) {
        bubbleViolations.push({
          code: 'LOCKED_TERM_VIOLATION',
          source: term.source,
          expected: term.target
        });
      }
    }

    // 3. Check locked character names: if translation uses a non-canonical alias while omitting locked name
    for (const ch of lockedChars) {
      if (!Array.isArray(ch.aliases) || ch.aliases.length === 0) continue;
      const hasCanonical = hasVietnameseToken(translation, ch.name);
      if (!hasCanonical) {
        const aliasStrings = ch.aliases
          .map((a) => (typeof a === 'string' ? a : typeof a?.value === 'string' ? a.value : ''))
          .filter(Boolean);
        const usedAlias = aliasStrings.find((a) => norm(a) !== norm(ch.name) && hasVietnameseToken(translation, a));
        if (usedAlias) {
          bubbleViolations.push({
            code: 'LOCKED_NAME_VIOLATION',
            characterId: ch.id,
            expected: ch.name,
            found: usedAlias
          });
        }
      }
    }

    if (bubbleViolations.length === 0) {
      return bubble;
    }

    for (const v of bubbleViolations) {
      violations.push({ order: bubble.order, ...v });
    }
    return {
      ...bubble,
      lockedViolation: bubbleViolations[0],
      lockedViolations: bubbleViolations,
      needsReview: true,
      verified: false
    };
  });

  return { bubbles: checked, violations };
}

/**
 * Builds a deterministic, safe scene summary when ungrounded relationships were rejected,
 * ensuring rejected A->B claims never leak back through freeform `scene_summary`.
 */
function sanitizeSceneSummary(rawSummary, bubbles, rejectedRels, lockedViolations = []) {
  const cleanRaw = typeof rawSummary === 'string' ? rawSummary.trim().slice(0, 600) : '';
  const hasRejected = Array.isArray(rejectedRels) && rejectedRels.length > 0;
  const hasViolations = Array.isArray(lockedViolations) && lockedViolations.length > 0;
  if (!hasRejected && !hasViolations) {
    return cleanRaw;
  }

  // If any rejected relationship or locked-violation pronoun/alias leaks into rawSummary,
  // replace with a safe neutral summary derived strictly from verified non-violating bubbles.
  const lowered = norm(cleanRaw);
  const leakedRejected = (rejectedRels || []).some((rej) => {
    const item = rej.item || {};
    const relLabel = norm(item.relationship);
    const selfTok = norm(item.self);
    const otherTok = norm(item.other);
    return (
      (relLabel && relLabel.length >= 3 && lowered.includes(relLabel)) ||
      (selfTok && otherTok && hasVietnameseToken(cleanRaw, selfTok) && hasVietnameseToken(cleanRaw, otherTok))
    );
  });
  const leakedViolation = (lockedViolations || []).some((v) => {
    if (v?.code === 'LOCKED_PRONOUN_VIOLATION' && Array.isArray(v.found)) {
      return v.found.some((tok) => tok && hasVietnameseToken(cleanRaw, tok));
    }
    if (v?.code === 'LOCKED_NAME_VIOLATION' && v.found) {
      return hasVietnameseToken(cleanRaw, v.found);
    }
    return false;
  });

  if (!leakedRejected && !leakedViolation) {
    return cleanRaw;
  }

  const verifiedLines = (bubbles || [])
    .filter(
      (b) =>
        b &&
        b.type !== 'sfx' &&
        !b.lockedViolation &&
        b.needsReview !== true &&
        b.verified !== false &&
        typeof b.translation === 'string' &&
        b.translation.trim()
    )
    .slice(0, 3)
    .map((b) => b.translation.trim());

  return verifiedLines.length > 0 ? verifiedLines.join(' / ').slice(0, 400) : '';
}

/**
 * Validates model-emitted memory_update & bubbles against strict ComicLens relationship policy.
 * Splits proposals into `{ sceneOnly, verifiedEvents, rejected }` with explicit reason codes.
 *
 * Rules:
 * 1. Speaker A + listener unknown -> NEVER accept A->B even if memory_update proposes it.
 * 2. Valid long-term RelationEvent MUST reference verified same-direction speech evidence on the page
 *    (confidence alone is not enough; co-occurrence alone is not enough; temporary emotion -> sceneOnly).
 * 3. Never infer reverse B->A automatically.
 * 4. Never overwrite user-locked characters/relationships; flag lock violations without blind string replace.
 */
export function validateRelationshipUpdates({
  bubbles = [],
  memoryUpdate = null,
  seriesMemory = null,
  existingRelationships = null,
  knownCharacterIds = [],
  timelinePoint = null,
  isRepair = false
} = {}) {
  const sceneOnly = [];
  const verifiedEvents = [];
  const rejected = [];

  const { bubbles: checkedBubbles, violations: lockedViolations } = checkLockedViolations(bubbles, seriesMemory);

  const preKnownIds = new Set(Array.isArray(knownCharacterIds) ? knownCharacterIds : []);
  const lockedCharIds = new Set();
  for (const ch of seriesMemory?.characters || []) {
    if (ch?.id) {
      preKnownIds.add(ch.id);
      if (ch.locked) lockedCharIds.add(ch.id);
    }
  }

  const lockedRelMap = new Map();
  const activeRelMap = new Map();
  for (const r of seriesMemory?.relationships || []) {
    if (r?.speakerId && r?.listenerId) {
      const k = `${r.speakerId}->${r.listenerId}`;
      if (r.locked) lockedRelMap.set(k, r);
      activeRelMap.set(k, r);
    }
  }
  if (Array.isArray(existingRelationships)) {
    for (const r of existingRelationships) {
      if (r?.speakerId && r?.listenerId) {
        const k = `${r.speakerId}->${r.listenerId}`;
        if (r.locked) lockedRelMap.set(k, r);
        activeRelMap.set(k, r);
      }
    }
  }

  const rawMem = memoryUpdate && typeof memoryUpdate === 'object' && !Array.isArray(memoryUpdate) ? memoryUpdate : {};
  const validCharIds = new Set(preKnownIds);
  const verifiedCharacters = [];

  if (Array.isArray(rawMem.characters)) {
    for (const ch of rawMem.characters) {
      if (!ch || typeof ch !== 'object') continue;
      const id = typeof ch.id === 'string' ? ch.id.trim() : '';
      const name = typeof ch.name === 'string' ? ch.name.trim() : '';
      if (!id || id === 'unknown' || !name) {
        rejected.push({
          kind: 'character',
          item: ch,
          reasonCode: REASON_CODES.UNDECLARED_CHARACTER,
          message: 'Nhân vật thiếu id hoặc tên hợp lệ.'
        });
        continue;
      }
      if (lockedCharIds.has(id)) {
        const lockedChar = (seriesMemory?.characters || []).find((c) => c.id === id);
        if (lockedChar && norm(lockedChar.name) !== norm(name)) {
          rejected.push({
            kind: 'character',
            item: { id, name },
            reasonCode: REASON_CODES.LOCKED_CHARACTER_PROTECTED,
            message: `Nhân vật ${id} đang bị khóa, không ghi đè tên.`
          });
          continue;
        }
      }
      const aliases = Array.isArray(ch.aliases)
        ? [...new Set(ch.aliases.filter((a) => typeof a === 'string' && a.trim()).map((a) => a.trim()))]
        : [];
      const role = typeof ch.role === 'string' && ch.role.trim() ? ch.role.trim() : '';
      const facts = Array.isArray(ch.facts)
        ? [...new Set(ch.facts.filter((f) => typeof f === 'string' && f.trim()).map((f) => f.trim()))]
        : [];
      validCharIds.add(id);
      verifiedCharacters.push({
        id,
        name,
        aliases,
        ...(role ? { role } : {}),
        ...(facts.length > 0 ? { facts } : {})
      });
    }
  }

  // Index verified same-direction dialogue bubbles on this page
  const pairBubbles = new Map();
  const speakerPresent = new Set();
  for (const b of checkedBubbles) {
    if (!b || b.type === 'sfx') continue;
    if (b.speakerId && b.speakerId !== 'unknown') speakerPresent.add(b.speakerId);
    if (b.listenerId && b.listenerId !== 'unknown') speakerPresent.add(b.listenerId);
    if (b.type !== 'speech') continue;
    if (!b.speakerId || b.speakerId === 'unknown' || !b.listenerId || b.listenerId === 'unknown') continue;
    if (b.speakerId === b.listenerId) continue;
    const key = `${b.speakerId}->${b.listenerId}`;
    if (!pairBubbles.has(key)) pairBubbles.set(key, []);
    pairBubbles.get(key).push(b);
  }

  const seenProposals = new Set();
  const verifiedRelationships = [];
  const rejectedRels = [];

  if (Array.isArray(rawMem.relationships)) {
    for (const rel of rawMem.relationships) {
      if (!rel || typeof rel !== 'object') continue;
      const speakerId = typeof rel.speakerId === 'string' && rel.speakerId.trim() ? rel.speakerId.trim() : 'unknown';
      const listenerId = typeof rel.listenerId === 'string' && rel.listenerId.trim() ? rel.listenerId.trim() : 'unknown';
      const self = typeof rel.self === 'string' ? rel.self.trim() : '';
      const other = typeof rel.other === 'string' ? rel.other.trim() : '';
      const relationship = typeof rel.relationship === 'string' ? rel.relationship.trim() : '';
      const proposal = { speakerId, listenerId, self, other, relationship };

      if (isRepair) {
        const entry = {
          kind: 'relationship',
          item: proposal,
          reasonCode: REASON_CODES.REPAIR_IMAGE_NO_LONG_TERM_MEMORY,
          message: 'Không nhận cập nhật quan hệ dài hạn từ ảnh ghép dịch bù.'
        };
        rejected.push(entry);
        rejectedRels.push(entry);
        continue;
      }

      if (speakerId === 'unknown') {
        const entry = {
          kind: 'relationship',
          item: proposal,
          reasonCode: REASON_CODES.UNKNOWN_SPEAKER,
          message: 'Không xác định người nói.'
        };
        rejected.push(entry);
        rejectedRels.push(entry);
        continue;
      }

      if (listenerId === 'unknown') {
        const entry = {
          kind: 'relationship',
          item: proposal,
          reasonCode: REASON_CODES.UNKNOWN_LISTENER,
          message: 'Không xác định người nghe.'
        };
        rejected.push(entry);
        rejectedRels.push(entry);
        continue;
      }

      if (speakerId === listenerId) {
        const entry = {
          kind: 'relationship',
          item: proposal,
          reasonCode: REASON_CODES.SELF_RELATIONSHIP,
          message: 'Người nói và người nghe không thể trùng nhau.'
        };
        rejected.push(entry);
        rejectedRels.push(entry);
        continue;
      }

      if (!isValidPronounValue(self) || !isValidPronounValue(other)) {
        const entry = {
          kind: 'relationship',
          item: proposal,
          reasonCode: REASON_CODES.INVALID_PRONOUNS,
          message: 'Đại từ self/other không hợp lệ.'
        };
        rejected.push(entry);
        rejectedRels.push(entry);
        continue;
      }

      // Empty validCharIds MUST NOT allow arbitrary hallucinated IDs
      if (!validCharIds.has(speakerId) || !validCharIds.has(listenerId)) {
        const entry = {
          kind: 'relationship',
          item: proposal,
          reasonCode: REASON_CODES.UNDECLARED_CHARACTER,
          message: `ID nhân vật chưa được khai báo hợp lệ (${speakerId} -> ${listenerId}).`
        };
        rejected.push(entry);
        rejectedRels.push(entry);
        continue;
      }

      const pairKey = `${speakerId}->${listenerId}`;
      if (seenProposals.has(pairKey)) {
        const entry = {
          kind: 'relationship',
          item: proposal,
          reasonCode: REASON_CODES.DUPLICATE_PROPOSAL,
          message: `Trùng đề xuất quan hệ cho ${pairKey} trên cùng trang.`
        };
        rejected.push(entry);
        rejectedRels.push(entry);
        continue;
      }
      seenProposals.add(pairKey);

      // Protect user-locked directed relationship
      if (lockedRelMap.has(pairKey)) {
        const locked = lockedRelMap.get(pairKey);
        if (norm(locked.self) !== norm(self) || norm(locked.other) !== norm(other)) {
          const entry = {
            kind: 'relationship',
            item: proposal,
            reasonCode: REASON_CODES.LOCKED_RELATIONSHIP_PROTECTED,
            message: `Quan hệ ${pairKey} đang bị người dùng khóa (${locked.self}/${locked.other}).`
          };
          rejected.push(entry);
          rejectedRels.push(entry);
          continue;
        }
      }

      // Rule 1 & 2: MUST have verified same-direction dialogue evidence on this page
      const matchingBubbles = pairBubbles.get(pairKey) || [];
      if (matchingBubbles.length === 0) {
        const bothPresent = speakerPresent.has(speakerId) && speakerPresent.has(listenerId);
        const entry = {
          kind: 'relationship',
          item: proposal,
          reasonCode: bothPresent ? REASON_CODES.CO_OCCURRENCE_ONLY : REASON_CODES.NO_SAME_DIRECTION_EVIDENCE,
          message: bothPresent
            ? `Hai nhân vật ${speakerId}, ${listenerId} chỉ cùng xuất hiện, thiếu thoại cùng hướng ${pairKey}.`
            : `Thiếu thoại cùng hướng ${pairKey} được xác thực trên trang.`
        };
        rejected.push(entry);
        rejectedRels.push(entry);
        continue;
      }

      // Filter out bubbles that failed lock checks (per plan §6: "Câu bị lỗi không trở thành bằng chứng lâu dài")
      const cleanEvidence = matchingBubbles.filter(
        (b) => !b.lockedViolation && typeof b.translation === 'string' && b.translation.trim()
      );
      if (cleanEvidence.length === 0) {
        const entry = {
          kind: 'relationship',
          item: proposal,
          reasonCode: REASON_CODES.LOCKED_VIOLATION_EVIDENCE,
          message: `Thoại đối chứng cho ${pairKey} vi phạm khóa hoặc thiếu bản dịch.`
        };
        rejected.push(entry);
        rejectedRels.push(entry);
        continue;
      }

      // Check whether this is temporary scene emotion / flashback / sarcasm vs confirmed long-term
      const existing = activeRelMap.get(pairKey);
      const isChange =
        existing && (norm(existing.self) !== norm(self) || norm(existing.other) !== norm(other));
      const allEvidenceTemporary = cleanEvidence.every((b) => isTemporaryEmotion(b.emotion));
      const proposalTemporary =
        rel.scope === 'scene' ||
        rel.temporary === true ||
        rel.isTemporary === true ||
        rel.status === 'scene_only' ||
        isTemporaryEmotion(relationship);
      const proposalUncertain =
        rel.isFlashback === true ||
        isUncertainOrFlashback(relationship) ||
        cleanEvidence.every((b) => isUncertainOrFlashback(b.emotion));

      if (proposalUncertain && rel.confirmed !== true) {
        sceneOnly.push({
          ...proposal,
          scope: 'scene',
          reasonCode: REASON_CODES.UNCERTAIN_OR_FLASHBACK,
          evidenceBubbleOrders: cleanEvidence.map((b) => b.order)
        });
        continue;
      }

      if ((proposalTemporary || (isChange && allEvidenceTemporary)) && rel.confirmed !== true) {
        sceneOnly.push({
          ...proposal,
          scope: 'scene',
          emotion: cleanEvidence[0]?.emotion || 'angry',
          reasonCode: REASON_CODES.TEMPORARY_SCENE_EMOTION,
          evidenceBubbleOrders: cleanEvidence.map((b) => b.order)
        });
        continue;
      }

      // Valid long-term verified RelationEvent (never infers reverse B->A!)
      // Stamp exact earliest bubble where the proposed pronoun pair actually takes effect (BUG-02 intra-page order).
      const sortedEvidence = [...cleanEvidence].sort((a, b) => (Number(a.order) || 1) - (Number(b.order) || 1));
      const pronounMatched = sortedEvidence.find((b) => {
        const unquoted = stripQuotedSegments(b.translation || '');
        return hasVietnameseToken(unquoted, self) || hasVietnameseToken(unquoted, other);
      });
      const firstEvidence = pronounMatched || sortedEvidence[0];
      const event = {
        seriesId: timelinePoint?.seriesId || seriesMemory?.seriesId || '',
        chapterOrder: Number.isFinite(timelinePoint?.chapterOrder) ? timelinePoint.chapterOrder : 0,
        pageIndex: Number.isFinite(timelinePoint?.pageIndex) ? timelinePoint.pageIndex : 0,
        bubbleOrder: Number.isFinite(firstEvidence?.order) && firstEvidence.order >= 1 ? firstEvidence.order : 1,
        speakerId,
        listenerId,
        self,
        other,
        relationship,
        status: 'verified',
        evidence: {
          bubbleOrders: sortedEvidence.map((b) => b.order),
          effectiveBubbleOrder: Number.isFinite(firstEvidence?.order) ? firstEvidence.order : 1,
          sampleOriginal: (firstEvidence.original || '').slice(0, 120),
          sampleTranslation: (firstEvidence.translation || '').slice(0, 120)
        },
        version: Number.isFinite(timelinePoint?.version) ? timelinePoint.version : 1,
        effective: true
      };

      verifiedEvents.push(event);
      verifiedRelationships.push(proposal);
    }
  }

  verifiedEvents.sort((a, b) => (Number(a.bubbleOrder) || 1) - (Number(b.bubbleOrder) || 1));
  const sanitizedSummary = sanitizeSceneSummary(
    rawMem.scene_summary,
    checkedBubbles,
    rejectedRels,
    lockedViolations
  );

  return {
    bubbles: checkedBubbles,
    sceneOnly,
    verifiedEvents,
    rejected,
    lockedViolations,
    sanitizedMemoryUpdate: {
      scene_summary: sanitizedSummary,
      characters: verifiedCharacters,
      relationships: verifiedRelationships
    }
  };
}
