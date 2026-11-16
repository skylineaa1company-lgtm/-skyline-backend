/**
 * DeduplicationEngine.js
 * Layer 5: Merges duplicate candidates into canonical company records.
 */

const crypto = require('crypto');

const AUTO_MERGE_THRESHOLD = 0.90;
const REVIEW_THRESHOLD = 0.70;

const LEGAL_SUFFIXES = [
  'inc',
  'incorporated',
  'llc',
  'ltd',
  'limited',
  'corp',
  'corporation',
  'gmbh',
  'plc',
  'co',
  'company'
];

function normalizeText(value) {
  if (typeof value !== 'string') return '';

  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeCompanyName(name) {
  const normalized = normalizeText(name);

  const words = normalized
    .split(' ')
    .filter(
      (word) =>
        word &&
        !LEGAL_SUFFIXES.includes(word)
    );

  return words.join(' ');
}

function normalizeWebsite(value) {
  if (!value || typeof value !== 'string') {
    return {
      website: null,
      domain: null,
      normalized_url: null
    };
  }

  let candidate = value.trim();

  if (!/^https?:\/\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }

  try {
    const url = new URL(candidate);

    const domain = url.hostname
      .toLowerCase()
      .replace(/^www\./, '');

    const normalizedUrl = `https://${domain}${url.pathname
      .replace(/\/+$/, '')
      .toLowerCase()}`;

    return {
      website: `https://${domain}`,
      domain,
      normalized_url: normalizedUrl
    };
  } catch {
    return {
      website: null,
      domain: null,
      normalized_url: null
    };
  }
}

function getTokenSet(text) {
  return new Set(
    text
      .split(' ')
      .filter(
        (word) => word.length > 1
      )
  );
}

function calculateTokenSetSimilarity(
  text1,
  text2
) {
  const set1 = getTokenSet(text1);
  const set2 = getTokenSet(text2);

  if (set1.size === 0 || set2.size === 0) {
    return 0;
  }

  let intersectionCount = 0;

  for (const token of set1) {
    if (set2.has(token)) {
      intersectionCount++;
    }
  }

  const unionCount = new Set([
    ...set1,
    ...set2
  ]).size;

  return intersectionCount / unionCount;
}

function calculateLevenshteinSimilarity(
  text1,
  text2
) {
  if (text1 === text2) return 1;
  if (!text1 || !text2) return 0;

  const distanceMatrix = [];

  for (
    let i = 0;
    i <= text1.length;
    i++
  ) {
    distanceMatrix[i] = [i];
  }

  for (
    let j = 0;
    j <= text2.length;
    j++
  ) {
    distanceMatrix[0][j] = j;
  }

  for (
    let i = 1;
    i <= text1.length;
    i++
  ) {
    for (
      let j = 1;
      j <= text2.length;
      j++
    ) {
      const substitutionCost =
        text1[i - 1] === text2[j - 1]
          ? 0
          : 1;

      distanceMatrix[i][j] = Math.min(
        distanceMatrix[i - 1][j] + 1,
        distanceMatrix[i][j - 1] + 1,
        distanceMatrix[i - 1][j - 1] +
          substitutionCost
      );
    }
  }

  const distance =
    distanceMatrix[text1.length][
      text2.length
    ];

  const maxLength = Math.max(
    text1.length,
    text2.length
  );

  return maxLength === 0
    ? 1
    : 1 - distance / maxLength;
}

function calculateNameSimilarity(
  name1,
  name2
) {
  const tokenScore =
    calculateTokenSetSimilarity(
      name1,
      name2
    );

  const editScore =
    calculateLevenshteinSimilarity(
      name1,
      name2
    );

  return tokenScore * 0.6 + editScore * 0.4;
}

function getLocationKey(candidate) {
  const city = normalizeText(
    candidate.city || ''
  );

  const country = normalizeText(
    candidate.country || ''
  );

  if (!city && !country) return null;

  return `${city}|${country}`;
}

function createMatchDecision(
  current,
  other
) {
  const currentDomain = current.domain;
  const otherDomain = other.domain;

  const currentName =
    normalizeCompanyName(
      current.company_name
    );

  const otherName =
    normalizeCompanyName(
      other.company_name
    );

  const nameSimilarity =
    calculateNameSimilarity(
      currentName,
      otherName
    );

  if (
    currentDomain &&
    otherDomain &&
    currentDomain === otherDomain
  ) {
    return {
      decision: 'merge',
      confidence: 0.98,
      reason: 'exact_domain_match'
    };
  }

  const currentLocation =
    getLocationKey(current);

  const otherLocation = getLocationKey(
    other
  );

  const sameLocation =
    currentLocation &&
    otherLocation &&
    currentLocation === otherLocation;

  if (
    nameSimilarity >=
      AUTO_MERGE_THRESHOLD &&
    sameLocation
  ) {
    return {
      decision: 'merge',
      confidence: 0.92,
      reason:
        'high_name_similarity_and_same_location'
    };
  }

  if (
    nameSimilarity >= REVIEW_THRESHOLD
  ) {
    return {
      decision: 'review',
      confidence: nameSimilarity,
      reason:
        'similar_company_name_requires_review'
    };
  }

  return {
    decision: 'no_match',
    confidence: nameSimilarity,
    reason: 'insufficient_similarity'
  };
}

function chooseCanonicalValue(
  current,
  other,
  field
) {
  const sourcePriority = {
    company_website: 3,
    google_business_profile: 2,
    linkedin_company_page: 2,
    business_directory: 1
  };

  const currentPriority =
    sourcePriority[
      current.source_type
    ] || 0;

  const otherPriority =
    sourcePriority[other.source_type] || 0;

  if (otherPriority > currentPriority) {
    return other[field];
  }

  return current[field];
}

function createCanonicalRecord(
  candidate
) {
  return {
    canonical_company_id: `comp_${crypto.randomUUID()}`,
    company_name:
      candidate.company_name,
    website: candidate.website,
    domain: candidate.domain,
    aliases: [],
    source_candidate_ids: [
      candidate.candidate_id
    ],
    source_types: [
      candidate.source_type
    ],
    match_confidence: 1,
    match_decisions: [],
    status: 'unique_candidate',
    created_at:
      new Date().toISOString()
  };
}

function mergeCandidate(
  canonicalRecord,
  candidate,
  matchDecision
) {
  canonicalRecord.source_candidate_ids.push(
    candidate.candidate_id
  );

  if (
    !canonicalRecord.source_types.includes(
      candidate.source_type
    )
  ) {
    canonicalRecord.source_types.push(
      candidate.source_type
    );
  }

  if (
    candidate.company_name &&
    candidate.company_name !==
      canonicalRecord.company_name
  ) {
    canonicalRecord.aliases.push(
      candidate.company_name
    );
  }

  const website =
    chooseCanonicalValue(
      canonicalRecord,
      candidate,
      'website'
    );

  const domain = chooseCanonicalValue(
    canonicalRecord,
    candidate,
    'domain'
  );

  if (website) {
    canonicalRecord.website = website;
  }

  if (domain) {
    canonicalRecord.domain = domain;
  }

  canonicalRecord.match_confidence =
    Math.max(
      canonicalRecord.match_confidence,
      matchDecision.confidence
    );

  canonicalRecord.match_decisions.push({
    matched_candidate_id:
      candidate.candidate_id,
    decision: matchDecision.decision,
    confidence:
      matchDecision.confidence,
    reason: matchDecision.reason,
    created_at:
      new Date().toISOString()
  });
}

function validateCandidate(candidate) {
  return Boolean(
    candidate &&
    candidate.candidate_id &&
    candidate.company_name
  );
}

class DeduplicationEngine {
  static async deduplicate(
    job,
    dependencies = {}
  ) {
    const { searchJobRepository } =
      dependencies;

    if (!searchJobRepository) {
      throw new Error(
        'searchJobRepository is required.'
      );
    }

    const candidates =
      job?.discoveryResult?.candidate_pool
        ?.candidates ||
      job?.candidate_pool?.candidates ||
      [];

    console.log(
      '[DeduplicationEngine] Candidate source check',
      {
        jobId: job?.jobId,
        discoveryResultCandidates:
          job?.discoveryResult
            ?.candidate_pool?.candidates
            ?.length || 0,
        topLevelCandidates:
          job?.candidate_pool
            ?.candidates?.length || 0,
        totalCandidates:
          candidates.length
      }
    );

    if (!Array.isArray(candidates)) {
      return {
        status: 'failed',
        code: 'INVALID_CANDIDATE_POOL',
        message:
          'Candidate pool must be an array.'
      };
    }

    const validCandidates =
      candidates.filter(validateCandidate);

    if (validCandidates.length === 0) {
      return {
        status: 'ready',
        code: 'NO_CANDIDATES',
        uniqueCount: 0,
        duplicatesRemoved: 0,
        reviewRequired: 0
      };
    }

    const canonicalRecords = [];
    const processedCandidateIds =
      new Set();
    const processedUrls = new Set();
    const reviewPairs = [];

    for (const current of validCandidates) {
      if (
        processedCandidateIds.has(
          current.candidate_id
        )
      ) {
        continue;
      }

      const currentWebsite =
        normalizeWebsite(current.website);

      const currentCandidate = {
        ...current,
        website: currentWebsite.website,
        domain: currentWebsite.domain,
        normalized_url:
          currentWebsite.normalized_url
      };

      if (
        currentCandidate.normalized_url &&
        processedUrls.has(
          currentCandidate.normalized_url
        )
      ) {
        continue;
      }

      if (
        currentCandidate.normalized_url
      ) {
        processedUrls.add(
          currentCandidate.normalized_url
        );
      }

      const canonicalRecord =
        createCanonicalRecord(
          currentCandidate
        );

      processedCandidateIds.add(
        current.candidate_id
      );

      for (const other of validCandidates) {
        if (
          other.candidate_id ===
          current.candidate_id
        ) {
          continue;
        }

        if (
          processedCandidateIds.has(
            other.candidate_id
          )
        ) {
          continue;
        }

        const otherWebsite =
          normalizeWebsite(other.website);

        const otherCandidate = {
          ...other,
          website: otherWebsite.website,
          domain: otherWebsite.domain,
          normalized_url:
            otherWebsite.normalized_url
        };

        if (
          otherCandidate.normalized_url &&
          processedUrls.has(
            otherCandidate.normalized_url
          )
        ) {
          continue;
        }

        const matchDecision =
          createMatchDecision(
            currentCandidate,
            otherCandidate
          );

        if (
          matchDecision.decision ===
          'merge'
        ) {
          mergeCandidate(
            canonicalRecord,
            otherCandidate,
            matchDecision
          );

          processedCandidateIds.add(
            other.candidate_id
          );

          if (
            otherCandidate.normalized_url
          ) {
            processedUrls.add(
              otherCandidate.normalized_url
            );
          }
        } else if (
          matchDecision.decision ===
          'review'
        ) {
          reviewPairs.push({
            canonical_candidate_id:
              current.candidate_id,
            other_candidate_id:
              other.candidate_id,
            confidence:
              matchDecision.confidence,
            reason:
              matchDecision.reason
          });
        }
      }

      canonicalRecords.push(
        canonicalRecord
      );
    }

    const duplicatesRemoved =
      validCandidates.length -
      canonicalRecords.length;

    const result = {
      jobId: job.jobId,
      status: 'deduplication_complete',
      unique_candidate_pool: {
        input_candidates:
          validCandidates.length,
        unique_candidates:
          canonicalRecords.length,
        duplicates_removed:
          duplicatesRemoved,
        review_required:
          reviewPairs.length,
        candidates: canonicalRecords
      },
      review_pairs: reviewPairs,
      updatedAt:
        new Date().toISOString()
    };

    console.log(
      '[DeduplicationEngine] Saving deduplication result',
      {
        jobId: job.jobId,
        inputCandidates:
          validCandidates.length,
        uniqueCandidates:
          canonicalRecords.length,
        duplicatesRemoved
      }
    );

    await searchJobRepository.updateDeduplicationResult(
      job.jobId,
      {
        deduplicationResult: result
      }
    );

    console.log(
      '[DeduplicationEngine] Deduplication result saved',
      {
        jobId: job.jobId,
        uniqueCandidates:
          canonicalRecords.length
      }
    );

    return {
      status: 'ready',
      code: 'DEDUPLICATION_COMPLETE',
      uniqueCount:
        canonicalRecords.length,
      duplicatesRemoved,
      reviewRequired:
        reviewPairs.length
    };
  }
}

module.exports = DeduplicationEngine;
