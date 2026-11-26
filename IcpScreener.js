/**
 * IcpScreener.js
 * Layer 6: Screens unique candidates against the ICP to approve/reject them for deep research.
 */

const APPROVE_THRESHOLD = 0.75;
const REVIEW_THRESHOLD = 0.45;

const MARKETING_AGENCY_SIGNALS = [
  'marketing agency',
  'advertising agency',
  'digital marketing agency',
  'branding agency',
  'creative agency',
  'creative studio',
  'pr agency',
  'public relations agency',
  'media agency',
  'seo agency',
  'social media agency',
  'performance marketing agency',
  'content marketing agency',
  'inbound marketing agency',
  'growth marketing agency',
  'marketing consultancy',
  'advertising company',
  'marketing company',
  'full service marketing',
  'full-service marketing',
  'digital agency',
  'brand agency',
  'communications agency'
];

const NON_AGENCY_SIGNALS = [
  'law firm',
  'legal services',
  'attorney',
  'lawyers',
  'financial services',
  'investment association',
  'asset management',
  'hedge fund',
  'private equity',
  'venture capital',
  'bank',
  'insurance',
  'telecommunications',
  'telecom',
  'news agency',
  'news outlet',
  'newspaper',
  'media company',
  'publisher',
  'government agency',
  'government body',
  'trade promotion',
  'trade association',
  'industry association',
  'nonprofit',
  'non-profit',
  'charity',
  'university',
  'college',
  'school',
  'event organiser',
  'event organizer',
  'conference organiser',
  'conference organizer',
  'convention organiser',
  'convention organizer',
  'exhibition organiser',
  'exhibition organizer'
];

const GENERIC_NON_COMPANY_TITLES = [
  'events',
  'event',
  'webinars',
  'webinar',
  'webinars and events',
  'events overview',
  'news',
  'articles',
  'blog',
  'contact',
  'about us',
  'careers',
  'jobs',
  'directory',
  'listings',
  'overview',
  'search results'
];

function normalizeText(value) {
  if (typeof value !== 'string') {
    return '';
  }

  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function toArray(value) {
  if (Array.isArray(value)) {
    return value;
  }

  if (value && typeof value === 'string') {
    return [value];
  }

  return [];
}

function containsWord(text, term) {
  const normalizedText = normalizeText(text);
  const normalizedTerm = normalizeText(term);

  if (!normalizedText || !normalizedTerm) {
    return false;
  }

  const escapedTerm = normalizedTerm.replace(
    /[.*+?^${}()|[\]\\]/g,
    '\\$&'
  );

  const pattern = new RegExp(
    `\\b${escapedTerm}\\b`,
    'i'
  );

  return pattern.test(normalizedText);
}

function containsAnyPhrase(text, phrases) {
  const normalizedText = normalizeText(text);

  if (!normalizedText) {
    return false;
  }

  return phrases.some(phrase => {
    const normalizedPhrase = normalizeText(phrase);

    if (!normalizedPhrase) {
      return false;
    }

    return normalizedText.includes(
      normalizedPhrase
    );
  });
}

function validateIcp(icp) {
  const industries = toArray(
    icp?.firmographics?.industries?.primary
  );

  const locations = toArray(
    icp?.firmographics?.locations?.must_have
  );

  return Boolean(
    icp &&
    icp.firmographics &&
    industries.length > 0 &&
    locations.length > 0
  );
}

function validateCandidate(candidate) {
  return Boolean(
    candidate &&
    (candidate.candidate_id ||
      candidate.canonical_company_id) &&
    candidate.company_name
  );
}

function getSearchableText(candidate) {
  return [
    candidate.company_name,
    candidate.description,
    candidate.website,
    candidate.domain,
    candidate.source_url,
    candidate.source_snippet,
    candidate.industry,
    candidate.city,
    candidate.country
  ]
    .filter(Boolean)
    .join(' ');
}

function isGenericNonCompanyTitle(candidate) {
  const companyName = normalizeText(
    candidate.company_name
  );

  if (!companyName) {
    return true;
  }

  return GENERIC_NON_COMPANY_TITLES.some(
    title =>
      companyName === normalizeText(title)
  );
}

function checkHardExclusions(candidate, icp) {
  const searchableText =
    getSearchableText(candidate);

  for (const exclusion of icp.exclusions || []) {
    const exclusionTerm =
      typeof exclusion === 'string'
        ? exclusion
        : exclusion?.exclusion;

    if (!exclusionTerm) {
      continue;
    }

    if (
      containsWord(
        searchableText,
        exclusionTerm
      )
    ) {
      return {
        rejected: true,
        reason: `hard_exclusion_${normalizeText(
          exclusionTerm
        ).replace(/\s+/g, '_')}`,
        evidence: {
          matched_exclusion: exclusionTerm,
          matched_text: searchableText
        }
      };
    }
  }

  if (isGenericNonCompanyTitle(candidate)) {
    return {
      rejected: true,
      reason: 'generic_non_company_title',
      evidence: {
        company_name: candidate.company_name,
        matched_text: searchableText
      }
    };
  }

  if (
    containsAnyPhrase(
      searchableText,
      NON_AGENCY_SIGNALS
    )
  ) {
    return {
      rejected: true,
      reason: 'company_type_not_icp_match',
      evidence: {
        company_name: candidate.company_name,
        matched_text: searchableText
      }
    };
  }

  return {
    rejected: false
  };
}

function checkIndustryMatch(candidate, icp) {
  const searchableText =
    getSearchableText(candidate);

  const primaryIndustries = toArray(
    icp.firmographics.industries.primary
  );

  const subIndustries = toArray(
    icp.firmographics.industries.sub_industries
  );

  const hasAgencySignal = containsAnyPhrase(
    searchableText,
    MARKETING_AGENCY_SIGNALS
  );

  const primaryIndustryMatch =
    primaryIndustries.some(industry =>
      containsWord(searchableText, industry)
    );

  const subIndustryMatch = subIndustries.some(
    subIndustry =>
      containsWord(searchableText, subIndustry)
  );

  if (hasAgencySignal && primaryIndustryMatch) {
    return {
      matched: true,
      confidence: 0.45,
      evidence:
        'Candidate has both a marketing-agency signal and a target primary industry match.'
    };
  }

  if (hasAgencySignal && subIndustryMatch) {
    return {
      matched: true,
      confidence: 0.4,
      evidence:
        'Candidate has both a marketing-agency signal and a target sub-industry match.'
    };
  }

  if (hasAgencySignal) {
    return {
      matched: true,
      confidence: 0.3,
      evidence:
        'Candidate has a marketing-agency signal, but no explicit target-industry match.'
    };
  }

  if (primaryIndustryMatch) {
    return {
      matched: true,
      confidence: 0.15,
      evidence:
        'Target primary industry term found, but no clear marketing-agency signal.'
    };
  }

  if (subIndustryMatch) {
    return {
      matched: true,
      confidence: 0.1,
      evidence:
        'Target sub-industry term found, but no clear marketing-agency signal.'
    };
  }

  return {
    matched: false,
    confidence: 0,
    evidence:
      'No marketing-agency signal or target-industry evidence found.'
  };
}

function checkLocationMatch(candidate, icp) {
  const candidateCity = normalizeText(
    candidate.city
  );

  const candidateCountry = normalizeText(
    candidate.country
  );

  const searchableText =
    getSearchableText(candidate);

  const targetLocations = toArray(
    icp.firmographics.locations.must_have
  );

  for (const location of targetLocations) {
    const targetCity = normalizeText(
      location?.city
    );

    const targetCountry = normalizeText(
      location?.country
    );

    const cityMatches =
      candidateCity &&
      targetCity &&
      candidateCity === targetCity;

    const countryMatches =
      candidateCountry &&
      targetCountry &&
      candidateCountry === targetCountry;

    const textCityMatches =
      targetCity &&
      containsWord(searchableText, targetCity);

    const textCountryMatches =
      targetCountry &&
      containsWord(
        searchableText,
        targetCountry
      );

    if (cityMatches && countryMatches) {
      return {
        matched: true,
        confidence: 0.3,
        evidence: `Structured city and country match: ${targetCity}, ${targetCountry}`
      };
    }

    if (cityMatches || countryMatches) {
      return {
        matched: true,
        confidence: 0.25,
        evidence: `Structured location match: ${targetCity || targetCountry}`
      };
    }

    if (textCityMatches && textCountryMatches) {
      return {
        matched: true,
        confidence: 0.2,
        evidence: `City and country terms found in candidate text: ${targetCity}, ${targetCountry}`
      };
    }

    if (textCityMatches || textCountryMatches) {
      return {
        matched: true,
        confidence: 0.15,
        evidence: `Location term found in candidate text: ${targetCity || targetCountry}`
      };
    }
  }

  return {
    matched: false,
    confidence: 0,
    evidence:
      'No location evidence found in available candidate data.'
  };
}

function checkWebsite(candidate) {
  if (candidate.domain || candidate.website) {
    return {
      matched: true,
      confidence: 0.1,
      evidence:
        'Candidate has a usable website or domain.'
    };
  }

  return {
    matched: false,
    confidence: 0,
    evidence:
      'No usable website or domain found.'
  };
}

function checkCompanySize(candidate, icp) {
  const employeeCount = Number(
    candidate.employee_count
  );

  if (!Number.isFinite(employeeCount)) {
    return {
      matched: false,
      confidence: 0,
      evidence:
        'Employee count is unknown; do not reject solely on this basis.'
    };
  }

  const minEmployees =
    icp.firmographics.company_size
      ?.min_employees;

  const maxEmployees =
    icp.firmographics.company_size
      ?.max_employees;

  const requirement =
    icp.firmographics.company_size
      ?.requirement;

  const isWithinRange =
    (!minEmployees ||
      employeeCount >= minEmployees) &&
    (!maxEmployees ||
      employeeCount <= maxEmployees);

  if (isWithinRange) {
    return {
      matched: true,
      confidence: 0.1,
      evidence: `Employee count ${employeeCount} is within the target range.`
    };
  }

  if (requirement === 'must_have') {
    return {
      matched: false,
      confidence: 0,
      reject: true,
      evidence: `Employee count ${employeeCount} is outside the required range.`
    };
  }

  return {
    matched: false,
    confidence: 0,
    evidence:
      'Employee count is outside the preferred range, but size is not mandatory.'
  };
}

function checkPositiveSignals(candidate, icp) {
  const positiveSignals = toArray(
    icp.positive_signals
  );

  const searchableText =
    getSearchableText(candidate);

  const matchedSignals = [];
  let confidence = 0;

  for (const signal of positiveSignals) {
    if (
      containsWord(searchableText, signal)
    ) {
      matchedSignals.push(signal);
      confidence += 0.05;
    }
  }

  return {
    matched: matchedSignals.length > 0,
    confidence: Math.min(confidence, 0.15),
    evidence: matchedSignals.length
      ? `Positive signals found: ${matchedSignals.join(', ')}`
      : 'No positive ICP signals found.'
  };
}

function calculateScreening(candidate, icp) {
  const checks = {
    industry: checkIndustryMatch(
      candidate,
      icp
    ),
    location: checkLocationMatch(
      candidate,
      icp
    ),
    website: checkWebsite(candidate),
    company_size: checkCompanySize(
      candidate,
      icp
    ),
    positive_signals: checkPositiveSignals(
      candidate,
      icp
    )
  };

  let score = 0;
  const matchedSignals = [];
  const missingEvidence = [];
  const ruleResults = {};

  for (const [
    ruleName,
    result
  ] of Object.entries(checks)) {
    ruleResults[ruleName] = result;

    if (result.matched) {
      score += result.confidence;
      matchedSignals.push(ruleName);
    } else {
      missingEvidence.push(ruleName);
    }

    if (result.reject) {
      return {
        score,
        matchedSignals,
        missingEvidence,
        ruleResults,
        hardFail: true,
        reason: `${ruleName}_outside_required_range`
      };
    }
  }

  return {
    score: Number(score.toFixed(2)),
    matchedSignals,
    missingEvidence,
    ruleResults,
    hardFail: false
  };
}

function createScreeningRecord(
  candidate,
  decision,
  score,
  matchedSignals,
  missingEvidence,
  reason,
  evidence
) {
  return {
    ...candidate,
    screening_score: score,
    screening_decision: decision,
    screening_reason: reason,
    matched_icp_signals: matchedSignals,
    missing_evidence: missingEvidence,
    screening_evidence: evidence,
    screened_at: new Date().toISOString()
  };
}

class IcpScreener {
  static async screen(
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
      job?.deduplicationResult
        ?.unique_candidate_pool?.candidates ||
      [];

    const icp = job?.icp;

    console.log(
      '[IcpScreener] screen() called',
      {
        jobId: job?.jobId,
        hasIcp: Boolean(icp),
        candidateCount: candidates.length
      }
    );

    if (!Array.isArray(candidates)) {
      return {
        status: 'failed',
        code: 'INVALID_CANDIDATE_POOL',
        message:
          'Unique candidate pool must be an array.'
      };
    }

    if (!validateIcp(icp)) {
      console.error(
        '[IcpScreener] Invalid ICP shape',
        {
          hasFirmographics: Boolean(
            icp?.firmographics
          ),
          industries:
            icp?.firmographics?.industries,
          locations:
            icp?.firmographics?.locations
        }
      );

      return {
        status: 'failed',
        code: 'INVALID_ICP',
        message:
          'ICP must include at least one target industry and one target location.'
      };
    }

    const validCandidates = candidates.filter(
      validateCandidate
    );

    console.log(
      '[IcpScreener] Valid candidates after ID validation',
      {
        inputCandidates: candidates.length,
        validCandidates:
          validCandidates.length
      }
    );

    if (validCandidates.length === 0) {
      return {
        status: 'ready',
        code: 'NO_CANDIDATES',
        approvedCount: 0,
        rejectedCount: 0,
        reviewCount: 0,
        moreDataCount: 0
      };
    }

    const approved = [];
    const rejected = [];
    const needsReview = [];
    const needsMoreData = [];

    for (const candidate of validCandidates) {
      const exclusionCheck =
        checkHardExclusions(candidate, icp);

      if (exclusionCheck.rejected) {
        rejected.push(
          createScreeningRecord(
            candidate,
            'rejected',
            0,
            [],
            [],
            exclusionCheck.reason,
            exclusionCheck.evidence
          )
        );

        continue;
      }

      const screening = calculateScreening(
        candidate,
        icp
      );

      if (screening.hardFail) {
        rejected.push(
          createScreeningRecord(
            candidate,
            'rejected',
            screening.score,
            screening.matchedSignals,
            screening.missingEvidence,
            screening.reason,
            screening.ruleResults
          )
        );

        continue;
      }

      const hasWebsite = Boolean(
        candidate.domain || candidate.website
      );

      const hasStrongIndustryEvidence =
        screening.ruleResults.industry
          .confidence >= 0.3;

      const hasLocationEvidence =
        screening.ruleResults.location
          .matched;

      if (
        screening.score >=
          APPROVE_THRESHOLD &&
        hasStrongIndustryEvidence &&
        hasLocationEvidence
      ) {
        approved.push(
          createScreeningRecord(
            candidate,
            'approved',
            screening.score,
            screening.matchedSignals,
            screening.missingEvidence,
            'meets_icp_screening_threshold',
            screening.ruleResults
          )
        );

        continue;
      }

      if (
        screening.score >=
          REVIEW_THRESHOLD &&
        hasWebsite &&
        hasStrongIndustryEvidence
      ) {
        needsReview.push(
          createScreeningRecord(
            candidate,
            'needs_review',
            screening.score,
            screening.matchedSignals,
            screening.missingEvidence,
            'partial_icp_match_requires_deep_research',
            screening.ruleResults
          )
        );

        continue;
      }

      if (
        hasWebsite &&
        hasStrongIndustryEvidence
      ) {
        needsReview.push(
          createScreeningRecord(
            candidate,
            'needs_review',
            screening.score,
            screening.matchedSignals,
            screening.missingEvidence,
            'insufficient_location_evidence_requires_deep_research',
            screening.ruleResults
          )
        );

        continue;
      }

      if (hasWebsite) {
        needsReview.push(
          createScreeningRecord(
            candidate,
            'needs_review',
            screening.score,
            screening.matchedSignals,
            screening.missingEvidence,
            'insufficient_industry_evidence_requires_deep_research',
            screening.ruleResults
          )
        );

        continue;
      }

      needsMoreData.push(
        createScreeningRecord(
          candidate,
          'needs_more_data',
          screening.score,
          screening.matchedSignals,
          screening.missingEvidence,
          'insufficient_data_to_confirm_icp_fit',
          screening.ruleResults
        )
      );
    }

    const result = {
      jobId: job.jobId,
      status: 'screening_complete',
      screening_summary: {
        input_candidates:
          validCandidates.length,
        approved_for_research:
          approved.length,
        rejected: rejected.length,
        needs_review: needsReview.length,
        needs_more_data:
          needsMoreData.length
      },
      research_candidates: approved,
      review_candidates: needsReview,
      rejected_candidates: rejected,
      more_data_candidates:
        needsMoreData,
      updatedAt: new Date().toISOString()
    };

    console.log(
      '[IcpScreener] Saving screening result',
      {
        jobId: job.jobId,
        inputCandidates:
          validCandidates.length,
        approved: approved.length,
        rejected: rejected.length,
        needsReview: needsReview.length,
        needsMoreData:
          needsMoreData.length
      }
    );

    await searchJobRepository.updateScreeningResult(
      job.jobId,
      {
        screeningResult: result
      }
    );

    console.log(
      '[IcpScreener] Screening result saved',
      {
        jobId: job.jobId,
        approved: approved.length,
        needsReview: needsReview.length
      }
    );

    return {
      status: 'ready',
      code: 'SCREENING_COMPLETE',
      approvedCount: approved.length,
      rejectedCount: rejected.length,
      reviewCount: needsReview.length,
      moreDataCount: needsMoreData.length
    };
  }
}

module.exports = IcpScreener;
