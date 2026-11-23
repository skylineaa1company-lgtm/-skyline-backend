// searchRoutes.js
const express = require('express');
const router = express.Router();
const { handleSearch, handleSearchStream } = require('./searchController');

// POST /api/search (Standard JSON response)
router.post('/', handleSearch);

// POST /api/search/stream (Server-Sent Events)
router.post('/stream', handleSearchStream);

module.exports = router;
