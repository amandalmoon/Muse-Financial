// NBER recession shading for macro time-series charts (chart
// expression stage 3). Bands come from the stored FRED USREC series
// (1 = recession month) through the same getIndicatorSeries action
// every indicator chart uses — no new collection. USREC is monthly
// and NBER dates are announced with a long lag, so the query is
// cached for an hour; collection invalidation still refreshes it.
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { bandsFromMonthlyFlag, type ChartBand } from "./charts";

export function useRecessionBands(enabled = true): ChartBand[] {
  const query = useQuery({
    queryKey: ["indicatorSeries", "fred:USREC"],
    queryFn: () => api.getIndicatorSeries({ id: "fred:USREC" }),
    enabled,
    staleTime: 60 * 60_000,
  });
  return useMemo(
    () => (enabled && query.data ? bandsFromMonthlyFlag(query.data.points) : []),
    [enabled, query.data],
  );
}
