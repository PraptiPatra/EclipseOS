// Place names for image captions, and a land/water test from the same NASA-derived water mask
// the globe uses for ocean glint.
const CITIES: [string, string, number, number][] = [
  ["Tokyo", "JP", 35.68, 139.69], ["Delhi", "IN", 28.61, 77.21], ["Shanghai", "CN", 31.23, 121.47], ["São Paulo", "BR", -23.55, -46.63],
  ["Mexico City", "MX", 19.43, -99.13], ["Cairo", "EG", 30.04, 31.24], ["Mumbai", "IN", 19.08, 72.88], ["Beijing", "CN", 39.9, 116.41],
  ["Dhaka", "BD", 23.81, 90.41], ["Osaka", "JP", 34.69, 135.5], ["New York", "US", 40.71, -74.01], ["Karachi", "PK", 24.86, 67.01],
  ["Buenos Aires", "AR", -34.6, -58.38], ["Istanbul", "TR", 41.01, 28.98], ["Kolkata", "IN", 22.57, 88.36], ["Lagos", "NG", 6.52, 3.38],
  ["Manila", "PH", 14.6, 120.98], ["Rio de Janeiro", "BR", -22.91, -43.17], ["Guangzhou", "CN", 23.13, 113.26], ["Los Angeles", "US", 34.05, -118.24],
  ["Moscow", "RU", 55.76, 37.62], ["Kinshasa", "CD", -4.44, 15.27], ["Lahore", "PK", 31.55, 74.34], ["Bangalore", "IN", 12.97, 77.59],
  ["Paris", "FR", 48.86, 2.35], ["Bogotá", "CO", 4.71, -74.07], ["Jakarta", "ID", -6.21, 106.85], ["Chennai", "IN", 13.08, 80.27],
  ["Lima", "PE", -12.05, -77.04], ["Bangkok", "TH", 13.76, 100.5], ["Seoul", "KR", 37.57, 126.98], ["Nagoya", "JP", 35.18, 136.91],
  ["Hyderabad", "IN", 17.39, 78.49], ["London", "GB", 51.51, -0.13], ["Tehran", "IR", 35.69, 51.39], ["Chicago", "US", 41.88, -87.63],
  ["Chengdu", "CN", 30.57, 104.07], ["Nanjing", "CN", 32.06, 118.8], ["Wuhan", "CN", 30.59, 114.31], ["Ho Chi Minh City", "VN", 10.82, 106.63],
  ["Luanda", "AO", -8.84, 13.23], ["Ahmedabad", "IN", 23.02, 72.57], ["Kuala Lumpur", "MY", 3.14, 101.69], ["Hong Kong", "HK", 22.32, 114.17],
  ["Riyadh", "SA", 24.71, 46.68], ["Baghdad", "IQ", 33.32, 44.36], ["Santiago", "CL", -33.45, -70.67], ["Pune", "IN", 18.52, 73.86],
  ["Madrid", "ES", 40.42, -3.7], ["Toronto", "CA", 43.65, -79.38], ["Houston", "US", 29.76, -95.37], ["Dallas", "US", 32.78, -96.8],
  ["Khartoum", "SD", 15.5, 32.56], ["Johannesburg", "ZA", -26.2, 28.05], ["Dar es Salaam", "TZ", -6.79, 39.21], ["Singapore", "SG", 1.35, 103.82],
  ["Nairobi", "KE", -1.29, 36.82], ["Addis Ababa", "ET", 9.03, 38.74], ["Barcelona", "ES", 41.39, 2.17], ["Yangon", "MM", 16.87, 96.2],
  ["Alexandria", "EG", 31.2, 29.92], ["Abidjan", "CI", 5.36, -4.01], ["Ankara", "TR", 39.93, 32.86], ["Kabul", "AF", 34.56, 69.21],
  ["Berlin", "DE", 52.52, 13.4], ["Sydney", "AU", -33.87, 151.21], ["Melbourne", "AU", -37.81, 144.96], ["Cape Town", "ZA", -33.92, 18.42],
  ["Casablanca", "MA", 33.57, -7.59], ["Jeddah", "SA", 21.49, 39.19], ["Dubai", "AE", 25.2, 55.27], ["Rome", "IT", 41.9, 12.5],
  ["Kyiv", "UA", 50.45, 30.52], ["Accra", "GH", 5.6, -0.19], ["Algiers", "DZ", 36.75, 3.06], ["Tashkent", "UZ", 41.3, 69.24],
  ["Athens", "GR", 37.98, 23.73], ["Montreal", "CA", 45.5, -73.57], ["Miami", "US", 25.76, -80.19], ["Atlanta", "US", 33.75, -84.39],
  ["Phoenix", "US", 33.45, -112.07], ["San Francisco", "US", 37.77, -122.42], ["Seattle", "US", 47.61, -122.33], ["Denver", "US", 39.74, -104.99],
  ["Vancouver", "CA", 49.28, -123.12], ["Anchorage", "US", 61.22, -149.9], ["Reykjavík", "IS", 64.15, -21.94], ["Oslo", "NO", 59.91, 10.75],
  ["Stockholm", "SE", 59.33, 18.07], ["Helsinki", "FI", 60.17, 24.94], ["Warsaw", "PL", 52.23, 21.01], ["Vienna", "AT", 48.21, 16.37],
  ["Lisbon", "PT", 38.72, -9.14], ["Dublin", "IE", 53.35, -6.26], ["Amsterdam", "NL", 52.37, 4.9], ["Zurich", "CH", 47.38, 8.54],
  ["Novosibirsk", "RU", 55.01, 82.93], ["Yekaterinburg", "RU", 56.84, 60.6], ["Irkutsk", "RU", 52.29, 104.3], ["Vladivostok", "RU", 43.12, 131.89],
  ["Yakutsk", "RU", 62.03, 129.73], ["Norilsk", "RU", 69.35, 88.2], ["Murmansk", "RU", 68.97, 33.08], ["Ulaanbaatar", "MN", 47.89, 106.91],
  ["Almaty", "KZ", 43.24, 76.89], ["Kathmandu", "NP", 27.72, 85.32], ["Lhasa", "CN", 29.65, 91.17], ["Ürümqi", "CN", 43.83, 87.62],
  ["Colombo", "LK", 6.93, 79.86], ["Perth", "AU", -31.95, 115.86], ["Darwin", "AU", -12.46, 130.84], ["Alice Springs", "AU", -23.7, 133.88],
  ["Auckland", "NZ", -36.85, 174.76], ["Port Moresby", "PG", -9.44, 147.18], ["Honolulu", "US", 21.31, -157.86], ["Manaus", "BR", -3.12, -60.02],
  ["Brasília", "BR", -15.79, -47.88], ["La Paz", "BO", -16.5, -68.15], ["Quito", "EC", -0.18, -78.47], ["Caracas", "VE", 10.48, -66.9],
  ["Havana", "CU", 23.11, -82.37], ["Panama City", "PA", 8.98, -79.52], ["Antananarivo", "MG", -18.88, 47.51], ["Windhoek", "NA", -22.56, 17.08],
  ["Dakar", "SN", 14.72, -17.47], ["Bamako", "ML", 12.64, -8.0], ["Niamey", "NE", 13.51, 2.11], ["N'Djamena", "TD", 12.13, 15.06],
  ["Tamanrasset", "DZ", 22.79, 5.52], ["Nouakchott", "MR", 18.08, -15.98], ["Tripoli", "LY", 32.89, 13.19], ["Muscat", "OM", 23.59, 58.41],
  ["Sana'a", "YE", 15.37, 44.19], ["Mogadishu", "SO", 2.05, 45.32], ["Kampala", "UG", 0.35, 32.58], ["Lusaka", "ZM", -15.39, 28.32],
  ["Harare", "ZW", -17.83, 31.05], ["Maputo", "MZ", -25.97, 32.57], ["Ushuaia", "AR", -54.8, -68.3], ["Punta Arenas", "CL", -53.16, -70.91],
  ["Nuuk", "GL", 64.18, -51.72], ["Longyearbyen", "SJ", 78.22, 15.65], ["Fairbanks", "US", 64.84, -147.72], ["Kiruna", "SE", 67.86, 20.23],
  ["McMurdo Station", "AQ", -77.85, 166.67], ["Hobart", "AU", -42.88, 147.33], ["Noumea", "NC", -22.27, 166.44], ["Suva", "FJ", -18.14, 178.44],
];

const R = 6371;
const toRad = (d: number) => (d * Math.PI) / 180;

export function distanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const a = Math.sin(toRad(lat2 - lat1) / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(toRad(lon2 - lon1) / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

function bearing(lat1: number, lon1: number, lat2: number, lon2: number): string {
  const y = Math.sin(toRad(lon2 - lon1)) * Math.cos(toRad(lat2));
  const x = Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) - Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lon2 - lon1));
  const b = (Math.atan2(y, x) * 180) / Math.PI;
  return ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(((b + 360) % 360) / 45) % 8];
}

/** "Near Cairo, EG" / "84 km SW of Cairo, EG" / "Remote: 1,240 km from Cairo, EG". */
export function describePlace(lat: number, lon: number): { label: string; nearest: string; km: number } {
  let best = CITIES[0], bd = Infinity;
  for (const c of CITIES) {
    const d = distanceKm(lat, lon, c[2], c[3]);
    if (d < bd) { bd = d; best = c; }
  }
  const name = `${best[0]}, ${best[1]}`;
  if (bd < 25) return { label: `Over ${name}`, nearest: name, km: bd };
  const dir = bearing(best[2], best[3], lat, lon);
  return { label: `${Math.round(bd).toLocaleString()} km ${dir} of ${name}`, nearest: name, km: bd };
}

export function formatLatLon(lat: number, lon: number): string {
  const f = (v: number, p: string, n: string) => `${Math.abs(v).toFixed(3)}° ${v >= 0 ? p : n}`;
  return `${f(lat, "N", "S")}  ${f(lon, "E", "W")}`;
}

/** Land/water from the 4K water mask (equirectangular, 1 = water). */
export class LandMask {
  private data: Uint8ClampedArray | null = null;
  private w = 0;
  private h = 0;
  constructor() {
    const img = new Image();
    img.src = `${import.meta.env.BASE_URL}textures/earth_water_4k.png`;
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = 1024; c.height = 512;
      const g = c.getContext("2d", { willReadFrequently: true })!;
      g.drawImage(img, 0, 0, 1024, 512);
      this.data = g.getImageData(0, 0, 1024, 512).data;
      this.w = 1024; this.h = 512;
    };
  }
  isLand(lat: number, lon: number): boolean {
    if (!this.data) return true;
    const x = Math.floor(((lon + 180) / 360) * this.w) % this.w;
    const y = Math.min(this.h - 1, Math.floor(((90 - lat) / 180) * this.h));
    return this.data[(y * this.w + x) * 4] < 128;
  }
}
