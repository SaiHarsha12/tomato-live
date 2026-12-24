const express = require('express');

function createTrackingRouter() {
  const router = express.Router();
  // SSE tracking endpoints will be implemented to match docs/BRIEF.md exactly.
  return router;
}

module.exports = { createTrackingRouter };
