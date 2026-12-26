export * from './facts';
export * from './files';
export * from './schemas';
export * from './errors';
export * from './storage';
export * from './text-extraction';
export * from './service';
export * from './pipeline';
export {
  structureCv,
  structurePortfolio,
  groundCvOutput,
  groundPortfolioOutput,
  ExtractionFailure,
  CV_RESPONSE_SCHEMA,
  PORTFOLIO_RESPONSE_SCHEMA,
  type ExtractedFact,
  type ExtractedProject,
} from './extraction/structure';
export { GroundingIndex, normaliseForMatch, clampConfidence } from './extraction/grounding';
export { isPublicAddress } from './portfolio/ip';
export {
  normalisePortfolioUrl,
  resolvePublicAddress,
  UrlNotAllowedError,
  type Resolver,
  type AddressPolicy,
} from './portfolio/url';
export { safeFetch, SafeFetchError } from './portfolio/safe-fetch';
export { isAllowedByRobots } from './portfolio/robots';
export {
  FirecrawlAdapter,
  UnconfiguredPortfolioAdapter,
  fetchPortfolioPage,
  PortfolioFetchError,
  type PortfolioPageAdapter,
  type PortfolioFetchDeps,
  type FetchedPage,
} from './portfolio/fetcher';
