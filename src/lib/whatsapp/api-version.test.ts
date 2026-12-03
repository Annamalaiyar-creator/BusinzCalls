import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_META_GRAPH_API_VERSION,
  getMetaGraphApiBase,
  getMetaGraphApiVersion,
  isValidGraphApiVersion,
} from './api-version';

describe('api-version', () => {
  const original = process.env.META_GRAPH_API_VERSION;

  afterEach(() => {
    if (original === undefined) {
      delete process.env.META_GRAPH_API_VERSION;
    } else {
      process.env.META_GRAPH_API_VERSION = original;
    }
  });

  it('defaults to v21.0 when META_GRAPH_API_VERSION is unset', () => {
    delete process.env.META_GRAPH_API_VERSION;
    expect(getMetaGraphApiVersion()).toBe(DEFAULT_META_GRAPH_API_VERSION);
    expect(getMetaGraphApiBase()).toBe('https://graph.facebook.com/v21.0');
  });

  it('uses configured META_GRAPH_API_VERSION when valid (e.g. v27.0)', () => {
    process.env.META_GRAPH_API_VERSION = 'v27.0';
    expect(getMetaGraphApiVersion()).toBe('v27.0');
    expect(getMetaGraphApiBase()).toBe('https://graph.facebook.com/v27.0');
  });

  it('throws on invalid META_GRAPH_API_VERSION format', () => {
    process.env.META_GRAPH_API_VERSION = '27';
    expect(() => getMetaGraphApiVersion()).toThrow(/Invalid META_GRAPH_API_VERSION/);
  });

  it('validates version strings accurately', () => {
    expect(isValidGraphApiVersion('v21.0')).toBe(true);
    expect(isValidGraphApiVersion('v27.0')).toBe(true);
    expect(isValidGraphApiVersion('27.0')).toBe(false);
    expect(isValidGraphApiVersion('v27')).toBe(false);
  });
});
