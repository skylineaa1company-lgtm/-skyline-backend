const express = require('express');
const router = express.Router();

// ✅ GET /api/locations/search - Proxies requests to Geoapify
router.get('/search', async (req, res) => {
  const { query } = req.query;
  
  if (!query || query.length < 2) {
    return res.status(400).json({ error: 'Query must be at least 2 characters' });
  }

  try {
    const apiKey = process.env.GEOAPIFY_API_KEY;
    if (!apiKey) throw new Error('Geoapify API Key missing in environment variables');

    // Using Geoapify Places API for broad location search (cities, countries, landmarks)
    const url = `https://api.geoapify.com/v2/places?text=${encodeURIComponent(query)}&limit=5&apiKey=${apiKey}`;
    
    const response = await fetch(url);
    
    if (!response.ok) {
      throw new Error(`Geoapify API returned status ${response.status}`);
    }

    const data = await response.json();

    // Format the data for our frontend to ensure consistency
    const locations = data.results.map(place => ({
      name: place.formatted, // e.g., "Lagos, Nigeria"
      lat: place.lat,
      lon: place.lon,
      country: place.country,
      city: place.city,
      state: place.state
    }));

    res.json(locations);

  } catch (error) {
    console.error('Geoapify Proxy Error:', error.message);
    res.status(500).json({ error: 'Failed to fetch locations from provider' });
  }
});

module.exports = router;
