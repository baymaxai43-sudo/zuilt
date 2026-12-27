import type { Metadata } from 'next';
import {
  Faq,
  Features,
  FinalCta,
  Footer,
  Hero,
  HowItWorks,
  LandingNav,
  Trust,
} from '@/components/landing';

export const metadata: Metadata = {
  title: { absolute: 'ZUILT · Your AI career agent, with you in control' },
  description:
    'ZUILT learns your verified professional identity, discovers opportunities that fit and runs a campaign for every goal, under approval rules you set. Now launching in early access.',
};

/**
 * Public landing page. Static: it does not read the session. "Get early access" and
 * "Join early access" go to the normal sign-up page; signed-in visitors who follow
 * "Sign in" are sent on to the app by /login. Nothing here shows real or sample data;
 * the hero visual is labelled as an illustration.
 */
export default function HomePage() {
  return (
    <div className="flex min-h-dvh flex-col bg-white">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-white focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:shadow-raised"
      >
        Skip to content
      </a>
      <LandingNav />
      <main id="main" className="flex-1">
        <Hero />
        <HowItWorks />
        <Features />
        <Trust />
        <Faq />
        <FinalCta />
      </main>
      <Footer />
    </div>
  );
}
