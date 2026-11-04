// searchRoutes.js
const express = require('express');
const router = express.Router();
const searchController = require('./searchController');

// POST /api/search (Standard JSON response)
router.post('/', searchController.handleSearch);

// POST /api/search/stream (Server-Sent Events for real-time tracking)
router.post('/stream', searchController.handleSearchStream);

module.exports = router;
