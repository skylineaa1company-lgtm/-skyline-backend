const express = require('express');
const router = express.Router();

// ✅ GET /api/locations/search - Proxies requests to Geoapify Geocoding API
router.get('/search', async (req, res) => {
  const { query } = req.query;
  
  if (!query || query.length < 2) {
    return res.status(400).json({ error: 'Query must be at least 2 characters' });
  }

  try {
    const apiKey = process.env.GEOAPIFY_API_KEY;
    
    // Check if API key is missing
    if (!apiKey) {
      console.error('❌ GEOAPIFY_API_KEY is missing in environment variables');
      return res.status(500).json({ error: 'Server configuration error: Missing API Key' });
    }

    // Using Geoapify Geocoding API for broader location search (Cities, Countries, Regions)
    // limit=5 ensures we don't get too many results
    const url = `https://api.geoapify.com/v1/geocode/search?text=${encodeURIComponent(query)}&limit=5&apiKey=${apiKey}`;
    
    const response = await fetch(url);
    
    if (!response.ok) {
      // Log the actual error from Geoapify for debugging
      const errorText = await response.text();
      console.error(`Geoapify Error (${response.status}):`, errorText);
      throw new Error(`Geoapify API returned status ${response.status}`);
    }

    const data = await response.json();

    // Check if features exist (GeoJSON format uses 'features' array)
    if (!data.features || !Array.isArray(data.features)) {
      console.error('Geoapify Response Format Error:', data);
      return res.status(500).json({ error: 'Invalid response from location provider' });
    }

    // Format the data for our frontend by mapping over 'features'
    const locations = data.features.map(feature => {
      const props = feature.properties;
      return {
        name: props.formatted, // e.g., "Lagos, Nigeria"
        lat: feature.geometry.coordinates[1], // Latitude is second in GeoJSON [lon, lat]
        lon: feature.geometry.coordinates[0], // Longitude is first in GeoJSON [lon, lat]
        country: props.country,
        city: props.city,
        state: props.state
      };
    });

    res.json(locations);

  } catch (error) {
    console.error('Geoapify Proxy Error:', error.message);
    res.status(500).json({ error: 'Failed to fetch locations from provider' });
  }
});

module.exports = router;
