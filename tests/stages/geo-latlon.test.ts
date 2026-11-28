import { describe, expect, it } from 'vitest';
import { regionFromLatLon } from '../../src/ingest/stages/geo.ts';

describe('regionFromLatLon', () => {
  it.each([
    ['Velbert, Germany', 51.35, 7.12, 'europe'],
    ['Lanyu, Taiwan', 22.08, 121.57, 'east-asia'],
    ['Alishan, Taiwan', 23.53, 120.6, 'east-asia'],
    ['Kochi, India', 9.93, 76.26, 'south-asia'],
    ['Kathmandu', 27.7, 85.32, 'south-asia'],
    ['Jakarta', -6.2, 106.8, 'southeast-asia'],
    ['Hanoi', 21.03, 105.85, 'southeast-asia'],
    ['Tokyo', 35.68, 139.69, 'east-asia'],
    ['Cairo', 30.04, 31.24, 'middle-east-north-africa'],
    ['Marrakesh', 31.63, -7.98, 'middle-east-north-africa'],
    ['Istanbul', 41.01, 28.98, 'middle-east-north-africa'],
    ['Nairobi', -1.29, 36.82, 'sub-saharan-africa'],
    ['Lagos', 6.52, 3.38, 'sub-saharan-africa'],
    ['Samarkand', 39.65, 66.96, 'central-asia'],
    ['New York', 40.71, -74.0, 'north-america'],
    ['Miami', 25.76, -80.19, 'north-america'],
    ['Havana', 23.11, -82.37, 'latin-america'],
    ['Mexico City', 19.43, -99.13, 'latin-america'],
    ['Tijuana', 32.51, -117.04, 'latin-america'],
    ['San Diego', 32.72, -117.16, 'north-america'],
    ['São Paulo', -23.55, -46.63, 'latin-america'],
    ['Sydney', -33.87, 151.21, 'oceania'],
    ['Suva, Fiji', -18.14, 178.44, 'oceania'],
    ['Honolulu', 21.3, -157.86, 'oceania'],
    ['Svalbard', 78.22, 15.65, 'polar'],
    ['McMurdo', -77.85, 166.67, 'polar'],
  ])('%s', (_name, lat, lon, region) => {
    expect(regionFromLatLon(lat, lon)).toBe(region);
  });
});
