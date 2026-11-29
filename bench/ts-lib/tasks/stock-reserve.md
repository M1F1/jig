Feature: reserve stock for a while (a customer at checkout), so two customers cannot buy the last unit.

Add `src/reservations.ts`, with everything exported from `src/index.ts`:

```ts
export type Reservation = { id: string; sku: string; qty: number; expires: number };
export type Store = { stock: Stock; reservations: Reservation[]; next: number };
```

- `newStore(stock: Stock): Store` returns `{ stock, reservations: [], next: 1 }`.
- `available(store, sku, now): number` is the units on hand minus the units in active reservations of that sku. A reservation is active while `now < expires`.
- `reserve(store, sku, qty, now, ttlMs): { store: Store; id: string }`
  - adds a reservation with id `r<next>` (so "r1", "r2", ...) and `expires = now + ttlMs`, and increases `next`;
  - throws when `available` is less than `qty`, or when `qty` is not a positive integer.
- `commit(store, id, now): Store` takes the reserved units out of stock and removes the reservation. It throws when the id is unknown or the reservation has expired.
- `release(store, id): Store` removes the reservation; an unknown id returns a store with the same content.

Times are milliseconds. No function changes its arguments. Add tests.
