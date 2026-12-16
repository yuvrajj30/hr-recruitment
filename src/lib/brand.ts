// The cafe's own name and look, in one place. The logo is drawn in src/components/brand/logo.tsx and the colours are in
// src/app/globals.css. The organisation's name on screen always comes from the database; the logo is shown only for the
// organisations listed here, so another company on the same system never carries this cafe's logo.
export const BRAND = { name: "The Crush Coffee", tagline: "Good coffee every day" } as const;

const BRAND_ORG_SLUGS: readonly string[] = ["the-trust-coffee", "the-crush-coffee"];

export const isBrandOrganization = (slug: string | undefined): boolean => slug !== undefined && BRAND_ORG_SLUGS.includes(slug);
