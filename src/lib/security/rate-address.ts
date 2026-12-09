// The address a visitor's attempts are counted under (sign-in limits, public applications, screening links).
// One IPv6 subscriber usually holds a whole /64, so counting each IPv6 address apart would let one person rotate
// through millions of them; IPv4 (and IPv4 written as IPv6) stays whole. Pure, so it can be tested on its own.
export function rateAddress(ip: string | null): string | null {
  if (!ip) return null;
  const a = ip.trim().toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (mapped) return mapped[1]!;
  // The same IPv4 address written in hex (::ffff:c000:201): counted as that IPv4 address, not in a shared /64 of zeros.
  const hex = /^(?:0{0,4}:){0,5}:?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(a);
  if (hex) {
    const n = (parseInt(hex[1]!, 16) << 16 >>> 0) + parseInt(hex[2]!, 16);
    return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
  }
  if (!a.includes(":")) return a;
  const [head = "", tail = ""] = a.split("::");
  const left = head ? head.split(":") : [];
  const right = a.includes("::") ? (tail ? tail.split(":") : []) : [];
  const groups = a.includes("::") ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}
