import { useAttention, useReviewQueue } from "../app/data";
import { AttentionLedger, ForecastPanel, ReviewBoard } from "../organisms";
import { RoleFrame } from "./RoleFrame";

/** Which review to take next, and who is about to breach the review SLA. */
export function ReviewerPage() {
  const queue = useReviewQueue();
  const attention = useAttention("reviewer");
  return (
    <RoleFrame audience="reviewer">
      <div className="page__wide">
        <ReviewBoard queue={queue} />
      </div>
      <div className="page__wide">
        <ForecastPanel
          audience="reviewer"
          resource={attention}
          id="review-forecast-title"
          title="About to breach the SLA"
          description="Reviews that will miss the SLA soon unless someone takes them."
          types={["review_sla_forecast"]}
          emptyTitle="No review is about to breach the SLA"
          emptyText="Every waiting review has time left."
        />
      </div>
      <div className="page__wide">
        <AttentionLedger
          audience="reviewer"
          resource={attention}
          id="review-attention-title"
          title="Needs your review"
          description="Aging reviews, failing checks and work products that did not validate."
          omit={["review_sla_forecast"]}
        />
      </div>
    </RoleFrame>
  );
}
