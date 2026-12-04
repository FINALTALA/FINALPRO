import {
  acceptedPublishedVersions,
  currentLegalVersions,
  DEFAULT_PRIVACY_VERSION,
  DEFAULT_TERMS_VERSION,
  missingAcceptances,
  publishedDocuments,
} from './legal';

describe('legal - published documents and acceptance (2026-12-04)', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });
  const clear = () => {
    delete process.env.LEGAL_TERMS_VERSION;
    delete process.env.LEGAL_PRIVACY_VERSION;
  };

  it('today: the terms are published, the privacy policy is not', () => {
    expect(DEFAULT_PRIVACY_VERSION).toBeNull();
    expect(currentLegalVersions({})).toEqual({
      TERMS: DEFAULT_TERMS_VERSION,
      PRIVACY: null,
    });
    expect(publishedDocuments(currentLegalVersions({}))).toEqual(['TERMS']);
  });

  it('a review API may publish one (an override); production ignores it', () => {
    const dev = { LEGAL_PRIVACY_VERSION: 'r1', NODE_ENV: 'development' };
    expect(publishedDocuments(currentLegalVersions(dev))).toEqual([
      'TERMS',
      'PRIVACY',
    ]);
    const prod = { LEGAL_PRIVACY_VERSION: 'r1', NODE_ENV: 'production' };
    expect(currentLegalVersions(prod).PRIVACY).toBeNull();
  });

  it('only published documents are asked for and recorded', () => {
    clear();
    expect(
      acceptedPublishedVersions({
        accept_terms: true,
        terms_version: DEFAULT_TERMS_VERSION,
      }),
    ).toEqual({ TERMS: DEFAULT_TERMS_VERSION });
    expect(() => acceptedPublishedVersions({})).toThrow();
    expect(() =>
      acceptedPublishedVersions({ accept_terms: true, terms_version: 'old' }),
    ).toThrow();
    process.env.LEGAL_PRIVACY_VERSION = 'r1';
    expect(() =>
      acceptedPublishedVersions({
        accept_terms: true,
        terms_version: DEFAULT_TERMS_VERSION,
      }),
    ).toThrow();
  });

  it('missing = the PUBLISHED documents she has not accepted at their current version', async () => {
    clear();
    const none = {
      legalAcceptance: { findMany: jest.fn().mockResolvedValue([]) },
    } as never;
    expect(await missingAcceptances(none, 'u1')).toEqual(['TERMS']);
    process.env.LEGAL_PRIVACY_VERSION = 'r1';
    const termsOnly = {
      legalAcceptance: {
        findMany: jest.fn().mockResolvedValue([{ document: 'TERMS' }]),
      },
    } as never;
    expect(await missingAcceptances(termsOnly, 'u1')).toEqual(['PRIVACY']);
  });
});
