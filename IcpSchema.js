/**
 * IcpSchema.js
 * Defines the strict OpenAI Structured Outputs schema for Layer 2.
 */

const stringOrNull = {
  anyOf: [
    { type: "string" },
    { type: "null" }
  ]
};

const numberOrNull = {
  anyOf: [
    { type: "number" },
    { type: "null" }
  ]
};

const ICP_SCHEMA = {
  type: "object",
  properties: {
    icp_summary: {
      type: "string"
    },
    target_company_definition: {
      type: "object",
      properties: {
        company_type: {
          type: "string"
        },
        business_model: {
          type: "string"
        },
        customer_type: {
          type: "string"
        },
        growth_stage: {
          type: "string"
        },
        ownership: {
          type: "string"
        }
      },
      required: [
        "company_type",
        "business_model",
        "customer_type",
        "growth_stage",
        "ownership"
      ],
      additionalProperties: false
    },
    firmographics: {
      type: "object",
      properties: {
        industries: {
          type: "object",
          properties: {
            primary: {
              type: "string"
            },
            sub_industries: {
              type: "array",
              items: {
                type: "string"
              }
            }
          },
          required: [
            "primary",
            "sub_industries"
          ],
          additionalProperties: false
        },
        locations: {
          type: "object",
          properties: {
            must_have: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  city: stringOrNull,
                  country: {
                    type: "string"
                  }
                },
                required: [
                  "city",
                  "country"
                ],
                additionalProperties: false
              }
            },
            preferred: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  city: stringOrNull,
                  country: {
                    type: "string"
                  }
                },
                required: [
                  "city",
                  "country"
                ],
                additionalProperties: false
              }
            },
            excluded: {
              type: "array",
              items: {
                type: "string"
              }
            }
          },
          required: [
            "must_have",
            "preferred",
            "excluded"
          ],
          additionalProperties: false
        },
        company_size: {
          type: "object",
          properties: {
            min_employees: numberOrNull,
            max_employees: numberOrNull,
            requirement: {
              type: "string",
              enum: [
                "must_have",
                "preferred",
                "not_required"
              ]
            },
            fallback_if_unknown: {
              type: "string",
              enum: [
                "allow_if_other_signals_strong",
                "exclude"
              ]
            }
          },
          required: [
            "min_employees",
            "max_employees",
            "requirement",
            "fallback_if_unknown"
          ],
          additionalProperties: false
        },
        business_model: {
          type: "object",
          properties: {
            must_have: {
              type: "array",
              items: {
                type: "string"
              }
            }
          },
          required: [
            "must_have"
          ],
          additionalProperties: false
        }
      },
      required: [
        "industries",
        "locations",
        "company_size",
        "business_model"
      ],
      additionalProperties: false
    },
    positive_signals: {
      type: "array",
      items: {
        type: "object",
        properties: {
          signal: {
            type: "string"
          },
          importance: {
            type: "string",
            enum: [
              "must_have",
              "preferred",
              "nice_to_have"
            ]
          },
          evidence_sources: {
            type: "array",
            items: {
              type: "string"
            }
          }
        },
        required: [
          "signal",
          "importance",
          "evidence_sources"
        ],
        additionalProperties: false
      }
    },
    exclusions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          exclusion: {
            type: "string"
          },
          type: {
            type: "string",
            enum: [
              "hard_exclusion",
              "soft_exclusion"
            ]
          },
          reason: {
            type: "string"
          }
        },
        required: [
          "exclusion",
          "type",
          "reason"
        ],
        additionalProperties: false
      }
    },
    match_evidence_required: {
      type: "array",
      items: {
        type: "object",
        properties: {
          field: {
            type: "string"
          },
          requirement: {
            type: "string"
          },
          acceptable_sources: {
            type: "array",
            items: {
              type: "string"
            }
          }
        },
        required: [
          "field",
          "requirement",
          "acceptable_sources"
        ],
        additionalProperties: false
      }
    },
    search_intent: {
      type: "object",
      properties: {
        primary_goal: {
          type: "string"
        },
        search_keywords: {
          type: "array",
          items: {
            type: "string"
          }
        },
        negative_keywords: {
          type: "array",
          items: {
            type: "string"
          }
        },
        preferred_sources: {
          type: "array",
          items: {
            type: "string"
          }
        }
      },
      required: [
        "primary_goal",
        "search_keywords",
        "negative_keywords",
        "preferred_sources"
      ],
      additionalProperties: false
    },
    confidence: {
      type: "number",
      minimum: 0,
      maximum: 1
    },
    ambiguities: {
      type: "array",
      items: {
        type: "string"
      }
    },
    clarification_required: {
      type: "boolean"
    }
  },
  required: [
    "icp_summary",
    "target_company_definition",
    "firmographics",
    "positive_signals",
    "exclusions",
    "match_evidence_required",
    "search_intent",
    "confidence",
    "ambiguities",
    "clarification_required"
  ],
  additionalProperties: false
};

module.exports = { ICP_SCHEMA };
