import { LogoMark } from "@/components/brand/logo";
import { isBrandOrganization } from "@/lib/brand";

// The top of both home pages: the greeting on the dark green of the shop sign.
export function WelcomeBanner({ firstName, description, orgSlug }: { firstName: string; description: string; orgSlug?: string }) {
  return (
    <header className="brand-panel relative overflow-hidden rounded-xl bg-surface px-5 py-6 sm:px-8 sm:py-8">
      <div className="relative z-10 max-w-[75%]">
        <h1 className="font-display text-2xl font-extrabold tracking-tight text-balance text-fg sm:text-3xl">Welcome, {firstName}</h1>
        <p className="mt-1.5 text-sm text-fg-muted">{description}</p>
      </div>
      {isBrandOrganization(orgSlug) && <LogoMark className="absolute -top-5 right-4 h-28 w-auto sm:-top-6 sm:right-10 sm:h-36" />}
    </header>
  );
}
