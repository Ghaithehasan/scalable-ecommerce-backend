export function isStockRejection(status, payload, productId) {
  return (
    status === 409 &&
    payload?.statusCode === 409 &&
    payload.message === `Insufficient stock for product ${productId}`
  );
}

export function validRaceCounts(
  requests,
  created,
  rejected,
  unexpected,
  limited,
  total,
) {
  return (
    requests === total &&
    created === 10 &&
    rejected === total - 10 &&
    unexpected === 0 &&
    limited === 0
  );
}
