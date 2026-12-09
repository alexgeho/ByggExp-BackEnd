// Google Maps Platform geocoding for the project-location picker. Used instead
// of Nominatim whenever GOOGLE_MAPS_API_KEY is set: Google resolves Nordic
// street addresses down to the house number, where OSM often only knows the
// street. The key never leaves the server — the app and admin keep calling our
// /projects/geocode/* endpoints, so switching provider needs no client release.

export type AddressSuggestion = {
  id: string;
  label: string;
  latitude: number;
  longitude: number;
};

// Places API (New) and Geocoding API return addresses in this language; "en"
// matches what Nominatim was asked for, so stored project labels stay uniform.
const LANGUAGE = "en";
// Results are biased (not restricted) towards the Nordics/Baltics, where the
// customers build — an address abroad is still found when typed in full.
const REGION = "se";

export const getGoogleMapsApiKey = (): string =>
  process.env.GOOGLE_MAPS_API_KEY?.trim() || "";

// Places API (New) Text Search: handles partial input ("Sõpruse 257") and
// returns coordinates in the same call, so one request per keystroke-debounce.
export async function searchAddressesWithGoogle(
  query: string,
  limit: number,
  apiKey: string,
): Promise<AddressSuggestion[]> {
  const response = await fetch(
    "https://places.googleapis.com/v1/places:searchText",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask": "places.id,places.formattedAddress,places.location",
      },
      body: JSON.stringify({
        textQuery: query,
        pageSize: limit,
        languageCode: LANGUAGE,
        regionCode: REGION,
      }),
    },
  );

  if (!response.ok) {
    throw new Error(
      `Google Places search failed with status ${response.status}`,
    );
  }

  const data = (await response.json()) as {
    places?: Array<{
      id?: string;
      formattedAddress?: string;
      location?: { latitude?: number; longitude?: number };
    }>;
  };

  const seenLabels = new Set<string>();
  return (data.places || []).reduce<AddressSuggestion[]>(
    (suggestions, place, index) => {
      const label = place.formattedAddress?.trim();
      const latitude = Number(place.location?.latitude);
      const longitude = Number(place.location?.longitude);

      if (
        !label ||
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude) ||
        seenLabels.has(label)
      ) {
        return suggestions;
      }

      seenLabels.add(label);
      suggestions.push({
        id: place.id || `${label}-${index}`,
        label,
        latitude,
        longitude,
      });
      return suggestions;
    },
    [],
  );
}

// Places Autocomplete (New): a bare street name ("Hamngatan") gives that street
// in several towns, where Text Search returns one guess (owner 09.12: Stockholm's
// Hamngatan was not offered). Coordinates come from Place Details per pick.
export async function autocompleteAddressesWithGoogle(
  query: string,
  limit: number,
  apiKey: string,
): Promise<AddressSuggestion[]> {
  const response = await fetch(
    "https://places.googleapis.com/v1/places:autocomplete",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Goog-Api-Key": apiKey },
      body: JSON.stringify({
        input: query,
        languageCode: LANGUAGE,
        regionCode: REGION,
      }),
    },
  );
  if (!response.ok) {
    throw new Error(
      `Google Places autocomplete failed with status ${response.status}`,
    );
  }
  const data = (await response.json()) as {
    suggestions?: Array<{ placePrediction?: { placeId?: string } }>;
  };
  const ids = (data.suggestions || [])
    .map((s) => s.placePrediction?.placeId)
    .filter((id): id is string => Boolean(id))
    .slice(0, limit);

  const details = await Promise.all(
    ids.map(async (id) => {
      const res = await fetch(
        `https://places.googleapis.com/v1/places/${encodeURIComponent(id)}?languageCode=${LANGUAGE}&regionCode=${REGION}`,
        {
          headers: {
            "X-Goog-Api-Key": apiKey,
            "X-Goog-FieldMask": "id,formattedAddress,location",
          },
        },
      );
      if (!res.ok) return null;
      return (await res.json()) as {
        id?: string;
        formattedAddress?: string;
        location?: { latitude?: number; longitude?: number };
      };
    }),
  );

  const seen = new Set<string>();
  const out: AddressSuggestion[] = [];
  details.forEach((place, index) => {
    const label = place?.formattedAddress?.trim();
    const latitude = Number(place?.location?.latitude);
    const longitude = Number(place?.location?.longitude);
    if (
      !label ||
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      seen.has(label)
    )
      return;
    seen.add(label);
    out.push({
      id: place?.id || `${label}-${index}`,
      label,
      latitude,
      longitude,
    });
  });
  return out;
}

// Geocoding API reverse lookup: the most precise address for a map tap / pin
// drag / GPS fix. Returns "" when Google knows no address there.
export async function reverseGeocodeWithGoogle(
  latitude: number,
  longitude: number,
  apiKey: string,
): Promise<string> {
  const params = new URLSearchParams({
    latlng: `${latitude},${longitude}`,
    language: LANGUAGE,
    key: apiKey,
  });
  const response = await fetch(
    `https://maps.googleapis.com/maps/api/geocode/json?${params.toString()}`,
  );

  if (!response.ok) {
    throw new Error(
      `Google reverse geocode failed with status ${response.status}`,
    );
  }

  const data = (await response.json()) as {
    status?: string;
    error_message?: string;
    results?: Array<{ formatted_address?: string; types?: string[] }>;
  };

  // The Geocoding API answers 200 even for a bad/unauthorised key; the real
  // outcome is in `status`.
  if (data.status === "ZERO_RESULTS") {
    return "";
  }
  if (data.status !== "OK") {
    throw new Error(
      `Google reverse geocode failed: ${data.status} ${data.error_message || ""}`.trim(),
    );
  }

  // Google returns several candidates (building, street, district, city …)
  // and the first is not always the building — on a street it can be the bare
  // road ("Sõpruse pst, Tallinn") with no house number. Prefer the first
  // house-level result, else fall back to Google's own first pick.
  const results = data.results || [];
  const precise = results.find((r) =>
    r.types?.some((type) => HOUSE_LEVEL_TYPES.has(type)),
  );
  return (precise || results[0])?.formatted_address?.trim() || "";
}

// Geocoding result types that carry a house number / building.
const HOUSE_LEVEL_TYPES = new Set(["street_address", "premise", "subpremise"]);
