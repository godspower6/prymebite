create extension if not exists pgcrypto;

-- 1. Customers linked to Supabase Auth
create table if not exists public.customers (
  id uuid primary key default gen_random_uuid(),
  auth_user_id uuid unique not null,
  full_name text not null,
  phone text unique not null,
  email text,
  default_zone text not null default 'Hostel B (RSU)',
  created_at timestamptz not null default now()
);

-- 2. Orders
create table if not exists public.orders (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers(id) on delete cascade,
  zone_name text not null,
  delivery_slot text not null default 'Express (35–45 mins)',
  subtotal_kobo bigint not null check (subtotal_kobo >= 0),
  delivery_fee_kobo bigint not null check (delivery_fee_kobo >= 0),
  total_kobo bigint not null check (total_kobo >= 0),
  status text not null default 'pending_payment'
    check (status in ('pending_payment', 'paid', 'preparing', 'out_for_delivery', 'delivered', 'cancelled')),
  payment_method text not null default 'opay'
    check (payment_method in ('paystack', 'opay', 'meal_credit', 'b2b_invoice')),
  paystack_reference text unique,
  kitchen_notified boolean not null default false,
  kitchen_notified_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_orders_kitchen_queue
  on public.orders (created_at)
  where status = 'paid' and kitchen_notified = false;

-- 3. Order line items
create table if not exists public.order_items (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  product_id text not null,
  quantity int not null check (quantity > 0),
  unit_price_kobo bigint not null check (unit_price_kobo >= 0)
);

-- 4. Student meal subscriptions
create table if not exists public.meal_subscriptions (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers(id) on delete cascade,
  plan_code text not null,
  total_credits int not null check (total_credits > 0),
  remaining_credits int not null check (remaining_credits >= 0),
  status text not null default 'active' check (status in ('active', 'exhausted', 'expired')),
  created_at timestamptz not null default now()
);

-- 5. Payment webhook audit log (idempotency)
create table if not exists public.paystack_events (
  reference text primary key,
  amount_kobo bigint not null,
  raw_payload jsonb,
  processed_at timestamptz not null default now()
);

-- 6. Atomic OPay/Paystack fulfillment RPC
create or replace function public.fulfill_paystack_order(
  p_reference text,
  p_amount_kobo bigint,
  p_raw_payload jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
as $$
declare
  v_order public.orders%rowtype;
  v_item record;
  v_credits int;
begin
  if exists (select 1 from public.paystack_events where reference = p_reference) then
    return jsonb_build_object('ok', true, 'duplicate', true);
  end if;

  select * into v_order
  from public.orders
  where paystack_reference = p_reference
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'order_not_found');
  end if;

  if v_order.total_kobo <> p_amount_kobo then
    return jsonb_build_object('ok', false, 'reason', 'amount_mismatch');
  end if;

  update public.orders
  set status = 'paid'
  where id = v_order.id;

  -- Grant meal credits if any subscription items were in this order
  for v_item in
    select product_id, quantity from public.order_items where order_id = v_order.id
  loop
    v_credits := case v_item.product_id
      when 'p-weekly' then 5
      when 'p-biweekly' then 10
      when 'p-monthly' then 20
      else 0
    end;

    if v_credits > 0 then
      insert into public.meal_subscriptions (customer_id, plan_code, total_credits, remaining_credits, status)
      values (v_order.customer_id, v_item.product_id, v_credits * v_item.quantity, v_credits * v_item.quantity, 'active');
    end if;
  end loop;

  insert into public.paystack_events (reference, amount_kobo, raw_payload)
  values (p_reference, p_amount_kobo, p_raw_payload);

  return jsonb_build_object('ok', true, 'order_id', v_order.id);
end;
$$;

-- 7. Atomic meal credit redemption RPC
create or replace function public.redeem_meal_credit(
  p_subscription_id uuid,
  p_order_id uuid
)
returns jsonb
language plpgsql
security definer
as $$
declare
  v_sub public.meal_subscriptions%rowtype;
begin
  select * into v_sub
  from public.meal_subscriptions
  where id = p_subscription_id
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'subscription_not_found');
  end if;

  if v_sub.status <> 'active' or v_sub.remaining_credits <= 0 then
    return jsonb_build_object('ok', false, 'reason', 'no_credits_remaining');
  end if;

  update public.meal_subscriptions
  set remaining_credits = remaining_credits - 1,
      status = case when remaining_credits - 1 = 0 then 'exhausted' else status end
  where id = v_sub.id
  returning * into v_sub;

  update public.orders
  set status = 'paid'
  where id = p_order_id;

  return jsonb_build_object('ok', true, 'remaining_credits', v_sub.remaining_credits);
end;
$$;