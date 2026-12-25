"use strict";

/**
 * Журнал для проверок, где сбоев быть не должно: сообщение об ошибке роняет
 * проверку. «Slow …» — не ошибка: так сервер пишет, что расчёт занял больше
 * порога, а на загруженной машине это случается с любым.
 */
function failOnError(message) {
    if (!/^Slow /u.test(message)) {
        throw new Error(message);
    }
}

module.exports = { failOnError };
