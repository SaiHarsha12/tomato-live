const express = require('express');

function createDispatchRouter() {
  const router = express.Router();
  // Enqueues dispatch jobs only; never runs dispatch logic inside an HTTP request.
  return router;
}

module.exports = { createDispatchRouter };
