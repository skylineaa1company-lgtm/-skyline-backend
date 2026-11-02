const express = require('express');
const router = express.Router();
const Industry = require('./Industry');

// ✅ GET /api/industries/search?q=fin
router.get('/search', async (req, res) => {
  const { q } = req.query;

  if (!q || q.length < 2) {
    return res.status(400).json({ error: 'Query must be at least 2 characters' });
  }

  try {
    // Use MongoDB Text Search for relevance across name, aliases, and keywords
    const industries = await Industry.find(
      { 
        $text: { $search: q },
        isActive: true 
      },
      { 
        score: { $meta: "textScore" } 
      }
    )
    .sort({ score: { $meta: "textScore" } })
    .limit(8)
    .select('name category level slug');

    // If text search yields few results, fall back to partial match on name/aliases
    if (industries.length < 3) {
      const fallback = await Industry.find({
        isActive: true,
        $or: [
          { name: { $regex: q, $options: 'i' } },
          { aliases: { $in: [new RegExp(q, 'i')] } }
        ]
      })
      .limit(8)
      .select('name category level slug');
      
      // Merge and deduplicate by ID
      const existingIds = new Set(industries.map(i => i._id.toString()));
      fallback.forEach(item => {
        if (!existingIds.has(item._id.toString())) {
          industries.push(item);
        }
      });
    }

    res.json({
      success: true,
      results: industries
    });

  } catch (error) {
    console.error('Industry Search Error:', error);
    res.status(500).json({ error: 'Failed to search industries' });
  }
});

module.exports = router;
