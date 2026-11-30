// searchRoutes.js
const express = require('express');
const router = express.Router();
const { handleSearch, handleSearchStream, handleLeadsPaginated } = require('./searchController');
const { enforceSearchLimit } = require('./searchLimits');

// POST /api/search — quota enforced
router.post('/', enforceSearchLimit, handleSearch);

// POST /api/search/stream — quota enforced
router.post('/stream', enforceSearchLimit, handleSearchStream);

// GET /api/search/leads/paginated — READ ONLY, no quota consumed
router.get('/leads/paginated', handleLeadsPaginated);

module.exports = router;
