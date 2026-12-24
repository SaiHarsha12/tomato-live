const openapiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '0.1.0',
    description:
      'Order dispatch and live tracking backend. All API routes are mounted under /api. Errors use one format: {"error":{"code":"...","message":"...","details":[]}}.',
  },
  paths: {
    '/health': {
      get: {
        summary: 'Service health check',
        responses: {
          200: { description: 'PostgreSQL and Redis healthy' },
          503: { description: 'Dependency unavailable', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
        },
      },
    },
    '/api/auth/register': {
      post: {
        summary: 'Register a new user account',
        description: 'Public registration allows customer, restaurant, or rider roles only (never admin).',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'name', 'role'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 8 },
                  name: { type: 'string' },
                  role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'User registered', content: { 'application/json': { schema: { $ref: '#/components/schemas/AuthResponse' } } } },
          400: { $ref: '#/components/responses/Error400' },
          409: { description: 'Email already exists', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
        },
      },
    },
    '/api/auth/login': {
      post: {
        summary: 'Login with email and password',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Authenticated', content: { 'application/json': { schema: { $ref: '#/components/schemas/AuthResponse' } } } },
          400: { $ref: '#/components/responses/Error400' },
          401: { $ref: '#/components/responses/Error401' },
        },
      },
    },
    '/api/eval/actors': {
      post: {
        summary: 'Bulk-create evaluation actors (ENABLE_EVAL=true only)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['near'],
                properties: {
                  riders: { type: 'integer', minimum: 0, default: 0 },
                  restaurants: { type: 'integer', minimum: 0, default: 0 },
                  customers: { type: 'integer', minimum: 0, default: 0 },
                  near: { $ref: '#/components/schemas/LatLng' },
                  rider_capacity: { type: 'integer', minimum: 1, default: 2 },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'Actors created with JWT tokens' },
          400: { $ref: '#/components/responses/Error400' },
          404: { description: 'Eval mode disabled', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
        },
      },
    },
    '/api/orders': {
      post: {
        summary: 'Create an order (idempotent)',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurant_id', 'items', 'delivery'],
                properties: {
                  restaurant_id: { type: 'string', format: 'uuid' },
                  items: {
                    type: 'array',
                    minItems: 1,
                    items: {
                      type: 'object',
                      required: ['name', 'qty', 'price'],
                      properties: {
                        name: { type: 'string' },
                        qty: { type: 'integer', minimum: 1 },
                        price: { type: 'integer', minimum: 0 },
                      },
                    },
                  },
                  delivery: { $ref: '#/components/schemas/LatLng' },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'Order created (or original response replayed)' },
          400: { $ref: '#/components/responses/Error400' },
          401: { $ref: '#/components/responses/Error401' },
          403: { $ref: '#/components/responses/Error403' },
          422: { description: 'Idempotency key reused with different body', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        summary: 'Get order details (owner or admin)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          200: { description: 'Order details' },
          401: { $ref: '#/components/responses/Error401' },
          403: { $ref: '#/components/responses/Error403' },
          404: { description: 'Order not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        summary: 'Transition order status',
        description:
          'PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED, plus CANCELLED. Guarded by conditional UPDATE ... WHERE id = ? AND status = ?.',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: {
                    type: 'string',
                    enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Order updated' },
          401: { $ref: '#/components/responses/Error401' },
          403: { $ref: '#/components/responses/Error403' },
          409: { description: 'Illegal transition, unpaid accept, or concurrent conflict', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        summary: 'Live order tracking via SSE',
        description: 'Streams snapshot, status, rider_location, eta, and heartbeat comments. Owning customer or admin only.',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          200: { description: 'text/event-stream SSE connection' },
          401: { $ref: '#/components/responses/Error401' },
          403: { $ref: '#/components/responses/Error403' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        summary: 'Signed payment webhook',
        description: 'Verifies X-Signature (t=<unix>,v1=<hex HMAC-SHA256>) on raw bytes before JSON parsing.',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string', example: 't=1700000000,v1=abcdef...' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['event_id', 'order_id', 'amount'],
                properties: {
                  event_id: { type: 'string' },
                  order_id: { type: 'string', format: 'uuid' },
                  amount: { type: 'integer', minimum: 0 },
                  provider: { type: 'string' },
                  event_type: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Payment recorded' },
          401: { $ref: '#/components/responses/Error401' },
          409: { description: 'Duplicate webhook event_id', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
          422: { description: 'Amount mismatch', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        summary: 'Update rider GPS location',
        description: 'Stores coordinates in Redis GEO and last-seen in a sorted set in one pipeline (no Postgres write per ping).',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/LatLng' } } },
        },
        responses: {
          200: { description: 'Location recorded and published' },
          400: { $ref: '#/components/responses/Error400' },
          401: { $ref: '#/components/responses/Error401' },
          403: { $ref: '#/components/responses/Error403' },
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        summary: 'List pending, unexpired dispatch offers for a rider',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          200: { description: '{"offers":[{"offer_id","order_id"}]}' },
          401: { $ref: '#/components/responses/Error401' },
          403: { $ref: '#/components/responses/Error403' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        summary: 'Accept a pending dispatch offer',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          200: { description: 'Offer accepted and rider assigned' },
          401: { $ref: '#/components/responses/Error401' },
          403: { $ref: '#/components/responses/Error403' },
          409: { description: 'Offer expired, already handled, or order unavailable', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
        },
      },
    },
    '/api/support/ask': {
      post: {
        summary: 'Ask support about an order (LLM with scoped tools + fallback)',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['order_id', 'question'],
                properties: {
                  order_id: { type: 'string', format: 'uuid' },
                  question: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Support answer with server-classified delay_reason and ETA' },
          400: { $ref: '#/components/responses/Error400' },
          401: { $ref: '#/components/responses/Error401' },
          403: { $ref: '#/components/responses/Error403' },
        },
      },
    },
    '/api/support/delay-reasons': {
      get: {
        summary: 'Aggregated delay reason counts (admin only)',
        security: [{ bearerAuth: [] }],
        responses: {
          200: { description: '{"counts":[{"reason","count"}]}' },
          401: { $ref: '#/components/responses/Error401' },
          403: { $ref: '#/components/responses/Error403' },
        },
      },
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
    },
    responses: {
      Error400: { description: 'Validation failed', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      Error401: { description: 'Unauthorized', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
      Error403: { description: 'Forbidden', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
    },
    schemas: {
      LatLng: {
        type: 'object',
        required: ['lat', 'lng'],
        properties: {
          lat: { type: 'number', minimum: -90, maximum: 90 },
          lng: { type: 'number', minimum: -180, maximum: 180 },
        },
      },
      AuthResponse: {
        type: 'object',
        required: ['token', 'user'],
        properties: {
          token: { type: 'string' },
          user: {
            type: 'object',
            required: ['id', 'role'],
            properties: {
              id: { type: 'string', format: 'uuid' },
              role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
            },
          },
        },
      },
      ErrorResponse: {
        type: 'object',
        required: ['error'],
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message', 'details'],
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              details: { type: 'array', items: { type: 'object' } },
            },
          },
        },
      },
    },
  },
};

module.exports = { openapiSpec };
