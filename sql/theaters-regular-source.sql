select distinct
    DATE_FORMAT(o.completed_at, '%d.%m.%Y') 'дата закрытия заказа',
    o.app_name,
    o.id 'номер заказа',
    `place`.`name` 'название площадки',
    o.user_id 'id пользователя',
    (opmm.item_amount + COALESCE(ref.`amount`, 0)) / 100 'Сумма заказа с учетом скидки',
    doo.value / 100 'депозит',
    ref.`amount` / 100 'частичный возврат',
    if (o.`refund_type` = 1, 'Да', '') 'полный возврат',
    tip.amount / 100 'сумма чаевых',
--    ROUND(o.`amount` * ((100 - o.`place_percent`) / 100), 2) / 100 'эквайринг (сумма заказа минус процент заведения)',
    IF (
        (
            select count(`order`.`id`)
            from `order`
            where `order`.`user_id` = o.user_id and `order`.`created_at` < o.`created_at` AND `order`.`is_payed` = 1 and `order`.`is_completed` = 1
        ) > 0,
        0,
        1
    ) 'первый заказ пользователя или нет (0 или 1)',
    ROUND(if (user_payout_bonus.id IS NOT NULL, user_payout_bonus.amount / 100, bartender_bonus_income.points / 100)) 'сумма бонуса в рублях или баллах'
from `order` o
    inner join place on o.`place_id` = place.id
    inner join place_app_name on place_app_name.place_id = place.id
    inner join (
        select order_id, sum(IF(deal_payout_type = 1, (`price` * `count`) * (1 - `discount` / 100), `price` * `count`)) item_amount
        from order_place_menu_map
        group by 1
    ) opmm on opmm.order_id = o.id
    left join deposit_order doo on o.`deposit_id` = doo.id
    left join tip on o.`tip_id` = tip.id
    left join user_payout_bonus on o.`closed_by` = user_payout_bonus.user_id AND user_payout_bonus.hash LIKE CONCAT(o.`id`, '%')
    left join bartender_bonus_income_order_map on bartender_bonus_income_order_map.order_id = o.id
    left join bartender_bonus_income on bartender_bonus_income.id = bartender_bonus_income_order_map.income_id
    left join (
    select opr.order_id, sum(opr.amount) `amount`
    from order_partial_refund opr
    group by opr.order_id
    ) ref ON ref.order_id = o.id
where
    `place_app_name`.`name` = 'TICKETLAND_APP'
    AND ((o.`is_payed` = 1
    and o.`is_completed` = 1) OR o.refund_type = 1)
    and o.`completed_at` >= '2026-10-01' and o.`completed_at` < '2026-11-01'
order by o.id
