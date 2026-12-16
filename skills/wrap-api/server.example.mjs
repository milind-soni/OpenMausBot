// One API's MCP server: copy to <sharedBotFolder>/apis/<name>/server.mjs, next to an unchanged mcp-stdio.mjs, and
// replace this example (Open-Meteo, a free weather API with no key) with the API you are wrapping.
import { serve } from "./mcp-stdio.mjs";

serve({
  name: "open-meteo",
  baseUrl: "https://api.open-meteo.com/v1",
  // A key in a header: auth: { env: "ACME_API_KEY", header: "Authorization", prefix: "Bearer " },
  // A key in the address: auth: { env: "ACME_API_KEY", query: "api_key" },
  tools: [
    {
      name: "weather_forecast",
      description: "Current weather and the daily forecast for a place, by latitude and longitude. Temperatures in °C, rain in mm, wind in km/h.",
      inputSchema: {
        type: "object",
        properties: {
          latitude: { type: "number", description: "Decimal degrees, e.g. 48.85 for Paris." },
          longitude: { type: "number", description: "Decimal degrees, e.g. 2.35 for Paris." },
          days: { type: "integer", minimum: 1, maximum: 16, description: "How many days of forecast. Default 3." },
        },
        required: ["latitude", "longitude"],
      },
      annotations: { readOnlyHint: true },
      run: async ({ latitude, longitude, days = 3 }, api) => {
        const answer = await api.get("/forecast", {
          latitude,
          longitude,
          current: "temperature_2m,weather_code,wind_speed_10m",
          daily: "temperature_2m_max,temperature_2m_min,precipitation_sum",
          forecast_days: days,
          timezone: "auto",
        });
        // Return the fields that matter, not the raw answer.
        return {
          now: answer.current,
          days: answer.daily.time.map((date, at) => ({
            date,
            high: answer.daily.temperature_2m_max[at],
            low: answer.daily.temperature_2m_min[at],
            rain: answer.daily.precipitation_sum[at],
          })),
        };
      },
    },
  ],
});
