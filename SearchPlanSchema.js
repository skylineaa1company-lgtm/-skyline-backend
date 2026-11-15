/**
 * SearchPlanSchema.js
 * Strict OpenAI Structured Outputs schema for Layer 3.
 */

const SEARCH_PLAN_SCHEMA = {
  type: "object",
  properties: {
    strategy: {
      type: "string"
    },
    max_candidates: {
      type: "number",
      minimum: 10,
      maximum: 40
    },
    max_searches: {
      type: "number",
      minimum: 4,
      maximum: 10
    },
    stop_condition: {
      type: "string"
    },
    queries: {
      type: "array",
      items: {
        type: "object",
        properties: {
          query_id: {
            type: "string"
          },
          query: {
            type: "string"
          },
          purpose: {
            type: "string"
          },
          priority: {
            type: "string",
            enum: [
              "high",
              "medium",
              "low"
            ]
          },
          expected_source_type: {
            type: "string",
            enum: [
              "company_website",
              "google_business_profile",
              "linkedin_company_page",
              "business_directory",
              "job_posting",
              "news_article",
              "industry_directory"
            ]
          },
          negative_keywords: {
            type: "array",
            items: {
              type: "string"
            }
          },
          max_results: {
            type: "number",
            minimum: 5,
            maximum: 20
          }
        },
        required: [
          "query_id",
          "query",
          "purpose",
          "priority",
          "expected_source_type",
          "negative_keywords",
          "max_results"
        ],
        additionalProperties: false
      }
    },
    source_priority: {
      type: "array",
      items: {
        type: "string",
        enum: [
          "company_website",
          "google_business_profile",
          "linkedin_company_page",
          "business_directory",
          "job_posting",
          "news_article",
          "industry_directory"
        ]
      }
    },
    exclusions: {
      type: "array",
      items: {
        type: "string"
      }
    },
    success_criteria: {
      type: "object",
      properties: {
        minimum_unique_candidates: {
          type: "number",
          minimum: 10,
          maximum: 30
        },
        minimum_strong_candidates: {
          type: "number",
          minimum: 8,
          maximum: 25
        },
        required_evidence: {
          type: "array",
          items: {
            type: "string"
          }
        }
      },
      required: [
        "minimum_unique_candidates",
        "minimum_strong_candidates",
        "required_evidence"
      ],
      additionalProperties: false
    }
  },
  required: [
    "strategy",
    "max_candidates",
    "max_searches",
    "stop_condition",
    "queries",
    "source_priority",
    "exclusions",
    "success_criteria"
  ],
  additionalProperties: false
};

module.exports = { SEARCH_PLAN_SCHEMA };
