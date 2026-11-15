/**
 * IcpSchema.js
 * Defines the strict structure for the Ideal Customer Profile (ICP).
 */

const ICP_SCHEMA = {
  type: "object",
  properties: {
    icp_summary: { type: "string" },
    target_company_definition: {
      type: "object",
      properties: {
        company_type: { type: "string" },
        business_model: { type: "string" },
        customer_type: { type: "string" },
        growth_stage: { type: "string" },
        ownership: { type: "string" }
      },
      required: ["company_type", "business_model"]
    },
    firmographics: {
      type: "object",
      properties: {
        industries: {
          type: "object",
          properties: {
            primary: { type: "string" },
            sub_industries: { type: "array", items: { type: "string" } }
          }
        },
        locations: {
          type: "object",
          properties: {
            must_have: { 
              type: "array", 
              items: { 
                type: "object", 
                properties: { city: { type: "string" }, country: { type: "string" } } 
              } 
            },
            excluded: { type: "array", items: { type: "string" } }
          }
        },
        company_size: {
          type: "object",
          properties: {
            min_employees: { type: "number" },
            max_employees: { type: "number" },
            requirement: { type: "string", enum: ["must_have", "preferred", "nice_to_have"] }
          }
        }
      },
      required: ["industries", "locations"]
    },
    positive_signals: {
      type: "array",
      items: {
        type: "object",
        properties: {
          signal: { type: "string" },
          importance: { type: "string", enum: ["must_have", "preferred", "nice_to_have"] },
          evidence_sources: { type: "array", items: { type: "string" } }
        },
        required: ["signal", "importance"]
      }
    },
    exclusions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          exclusion: { type: "string" },
          type: { type: "string", enum: ["hard_exclusion", "soft_exclusion"] },
          reason: { type: "string" }
        },
        required: ["exclusion", "type"]
      }
    },
    match_evidence_required: {
      type: "array",
      items: {
        type: "object",
        properties: {
          field: { type: "string" },
          requirement: { type: "string" },
          acceptable_sources: { type: "array", items: { type: "string" } }
        },
        required: ["field", "requirement"]
      }
    },
    search_intent: {
      type: "object",
      properties: {
        primary_goal: { type: "string" },
        search_keywords: { type: "array", items: { type: "string" } },
        negative_keywords: { type: "array", items: { type: "string" } },
        preferred_sources: { type: "array", items: { type: "string" } }
      },
      required: ["primary_goal", "search_keywords"]
    },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    ambiguities: { type: "array", items: { type: "string" } },
    clarification_required: { type: "boolean" }
  },
  required: [
    "icp_summary", 
    "target_company_definition", 
    "firmographics", 
    "positive_signals", 
    "exclusions", 
    "search_intent", 
    "confidence", 
    "clarification_required"
  ]
};

module.exports = { ICP_SCHEMA };
