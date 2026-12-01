'use strict';
// A1 thread-using libraries: the express-pg app plus one library chosen by
// A1_LIB, set up at preload the way an app would, with that library's own
// fork-hooks fix.
//   pino-transport  pino.transport() (a worker_threads worker)
//   pino-transport-lazy  the transport is created in each worker only
//   sharp           one resize at preload (libvips thread pool)
//   sharp-lazy      sharp is required and used in each worker only
//   otel            OpenTelemetry NodeSDK, HTTP instrumentation, OTLP exporter

const { createRequire } = require('module');
const base = require('../express-pg/app.js');

const req = createRequire(__filename);
const lib = process.env.A1_LIB;

function pinoTransport() {
  const pino = req('pino');
  const transport = pino.transport({ target: 'pino/file', options: { destination: '/dev/null' } });
  const log = pino(transport);
  log.info('started');
  return {
    log,
    close: () => new Promise((resolve) => {
      transport.once('close', resolve);
      transport.end();
    }),
  };
}

async function sharpResize() {
  const sharp = req('sharp');
  await sharp({ create: { width: 64, height: 64, channels: 3, background: '#808080' } })
    .resize(16, 16).png().toBuffer();
}

function otel() {
  const { NodeSDK } = req('@opentelemetry/sdk-node');
  const { HttpInstrumentation } = req('@opentelemetry/instrumentation-http');
  const { OTLPTraceExporter } = req('@opentelemetry/exporter-trace-otlp-http');
  const sdk = new NodeSDK({
    traceExporter: new OTLPTraceExporter({ url: 'http://127.0.0.1:4318/v1/traces' }),
    instrumentations: [new HttpInstrumentation()],
  });
  sdk.start();
  return sdk;
}

exports.load = async (opts = {}) => {
  if (opts.routesOnly) return base.load(opts);
  let state = null;
  if (lib === 'pino-transport') state = pinoTransport();
  if (lib === 'sharp') await sharpResize();
  if (lib === 'otel') state = otel();
  const app = await base.load(opts);
  const { beforeFork, afterFork } = app;
  app.beforeFork = async () => {
    await beforeFork();
    if (lib === 'pino-transport') await state.close();
    if (lib === 'otel') await state.shutdown();
  };
  app.afterFork = async () => {
    await afterFork();
    if (lib === 'pino-transport' || lib === 'pino-transport-lazy') state = pinoTransport();
    if (lib === 'sharp-lazy') await sharpResize();
    if (lib === 'otel') state = otel();
  };
  return app;
};
