// searchRoutes.js
const express = require('express');
const router = express.Router();
const { handleSearch, handleSearchStream, handleLeadsPaginated } = require('./searchController');

// POST /api/search (Standard JSON response)
router.post('/', handleSearch);

// POST /api/search/stream (Server-Sent Events)
router.post('/stream', handleSearchStream);

// GET /api/search/leads/paginated?q=QUERY&page=1&pageSize=10
router.get('/leads/paginated', handleLeadsPaginated);

module.exports = router;
