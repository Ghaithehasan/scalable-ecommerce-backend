import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';
import type { Request, Response, NextFunction } from 'express';
import { correlationHeader, observe, replica, withCorrelation } from './observability';

const durationBuckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, Infinity];
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

type Series = {
  count: number;
  sum: number;
  buckets: number[];
};

export class HttpObservability {
  private readonly series = new Map<string, Series>();

  readonly middleware = (request: Request, response: Response, next: NextFunction) => {
    const id = randomUUID();
    const started = performance.now();
    response.setHeader(correlationHeader, id);

    response.once('finish', () => {
      const path = (request.route as { path?: unknown } | undefined)?.path;
      const route = typeof path === 'string' ? path : 'unmatched';
      if (route === '/health' || route === '/health/') return;

      const method = methods.has(request.method) ? request.method : 'OTHER';
      const status = response.statusCode;
      const duration = performance.now() - started;
      const labels = `replica=${JSON.stringify(replica)},method=${JSON.stringify(method)},route=${JSON.stringify(route)},status_class="${Math.floor(status / 100)}xx"`;
      let metric = this.series.get(labels);
      if (!metric) {
        metric = { count: 0, sum: 0, buckets: durationBuckets.map(() => 0) };
        this.series.set(labels, metric);
      }

      metric.count++;
      const seconds = duration / 1000;
      metric.sum += seconds;
      durationBuckets.forEach((bound, i) => {
        if (seconds <= bound) metric.buckets[i]++;
      });

      observe('http.request.completed', {
        correlation_id: id,
        method,
        route,
        status_code: status,
        duration_ms: Number(duration.toFixed(2)),
      }, status >= 500 ? 'error' : 'info');
    });

    withCorrelation(id, next);
  };

  // Prometheus scrapes each replica on the internal network, bypassing Nginx.
  async listen(): Promise<void> {
    const server = createServer((request, response) => {
      if (request.method !== 'GET' || request.url !== '/metrics') {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, {
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
      });
      response.end(this.metrics());
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(9464, '0.0.0.0', () => {
        server.off('error', reject);
        server.unref();
        resolve();
      });
    });
  }

  private metrics(): string {
    const counts = [
      '# HELP app_http_requests_total Completed HTTP requests excluding /health.',
      '# TYPE app_http_requests_total counter',
    ];
    const durations = [
      '# HELP app_http_request_duration_seconds Time to finish the HTTP response.',
      '# TYPE app_http_request_duration_seconds histogram',
    ];
    for (const [labels, metric] of this.series) {
      counts.push(`app_http_requests_total{${labels}} ${metric.count}`);
      durationBuckets.forEach((bound, i) => {
        const le = Number.isFinite(bound) ? bound : '+Inf';
        durations.push(
          `app_http_request_duration_seconds_bucket{${labels},le="${le}"} ${metric.buckets[i]}`,
        );
      });
      durations.push(
        `app_http_request_duration_seconds_sum{${labels}} ${metric.sum}`,
        `app_http_request_duration_seconds_count{${labels}} ${metric.count}`,
      );
    }
    return [...counts, ...durations, ''].join('\n');
  }
}
