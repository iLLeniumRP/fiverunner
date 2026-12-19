--[[
    FiveRunner's oxmysql: the exports of oxmysql, which this script gives in
    place of oxmysql's JavaScript, as FiveRunner runs only Lua.

    Each export hands what it gets to FiveRunner, which runs its queries as
    oxmysql's JavaScript runs them, at the next tick, and gives their results
    back with the event __fiverunner_internal:oxmysqlResponse, with the token
    the export got, once it has them, or as the export starts, when what it
    got fails before oxmysql would await. The exports call back as oxmysql's
    do, and those
    that oxmysql gives as promises, the _async and Sync ones, give what
    promises of JavaScript give the runtimes that call them: a table whose
    __cfx_async_retval takes a callback, which they call with their results
    once they have them.

    The exports oxmysql gives as those of mysql-async and ghmattimysql, which
    it provides, are here too.

    Results come packed, as FiveRunner packs what oxmysql's JavaScript gives:
    functions of other runtimes, such as those of JavaScript, get them as they
    are, rows with their null columns, in the order of their columns, which
    tables of Lua do not keep. Lua gets them unpacked, without their nils, as
    it gets them from oxmysql's JavaScript.
]]

local call = FiverunnerOxmysql
local msgpack_pack, msgpack_unpack, msgpack_pack_args = msgpack.pack, msgpack.unpack, msgpack.pack_args
local Citizen_InvokeFunctionReference = Citizen.InvokeFunctionReference
local GetInvokingResource = GetInvokingResource
local type, rawget, pcall, tostring, setmetatable = type, rawget, pcall, tostring, setmetatable

-- The packed arguments of a call with one value, and with an array of one: a
-- fixarray of one element before the packed value.
local ONE = '\145'

-- The callbacks of operations that FiveRunner runs, by their tokens.
local pending = {}

-- The callbacks of this script, which get results packed: (ok, packed).
local internal = setmetatable({}, { __mode = 'k' })

local function packedCallback(callback)
    internal[callback] = true
    return callback
end

-- The reference of a function of another runtime.
local function referenceOf(value)
    return type(value) == 'table' and rawget(value, '__cfx_functionReference') or nil
end

-- Calls back with the packed result of an operation: what it gave, or nil and the message of its error.
local function respond(callback, ok, packed)
    -- oxmysql ignores the errors of callbacks, which their own runtimes report.
    if internal[callback] then
        pcall(callback, ok, packed)
        return
    end
    local ref = referenceOf(callback)
    if ok and ref then
        pcall(Citizen_InvokeFunctionReference, ref, ONE .. packed)
    elseif ok then
        pcall(callback, msgpack_unpack(packed))
    else
        pcall(callback, nil, msgpack_unpack(packed))
    end
end

-- Starts an operation with its arguments, nils too, which calls back with
-- its result once it has it, or at once when it had it as it started.
local function start(callback, method, ...)
    local started = call(method, msgpack_pack_args(...))
    if callback == nil then
        return
    end
    if started[2] then
        pending[started[1]] = callback
    elseif started[3] ~= nil then
        respond(callback, started[3], started[4])
    end
end

-- Whether a value is a function, as JavaScript has functions of other runtimes.
local function isFunction(value)
    return type(value) == 'function' or referenceOf(value) ~= nil
end

AddEventHandler('__fiverunner_internal:oxmysqlResponse', function(token, ok, packed)
    local callback = pending[token]
    if callback == nil then
        return
    end
    pending[token] = nil
    respond(callback, ok, packed)
end)

-- What a promise of JavaScript gives other runtimes: a function that takes a
-- callback, which gets the results, or nil and the message of the error.
-- `run` starts what the promise awaits, with a function that settles it with
-- what it packed.
local function promise(run)
    local settled, listener
    local function settle(ok, packed)
        if settled then
            return
        end
        settled = { ok, packed }
        if listener then
            local ref = referenceOf(listener)
            if ok and ref then
                -- The results as an array of one: listener({ value }).
                Citizen_InvokeFunctionReference(ref, ONE .. ONE .. packed)
            elseif ok then
                listener({ msgpack_unpack(packed) }, nil)
            else
                listener(nil, msgpack_unpack(packed))
            end
        end
    end
    local ok, err = pcall(run, settle)
    if not ok then
        settle(false, msgpack_pack(tostring(err)))
    end
    return {
        __cfx_async_retval = function(callback)
            listener = callback
            if settled then
                local done = settled
                settled = nil
                settle(done[1], done[2])
            end
        end,
    }
end

--[[ Connecting ]]

local ready = false
local awaiting = {}

local TRUE = msgpack_pack(true)

Citizen.SetTimeout(0, function()
    start(function()
        ready = true
        for _, settle in ipairs(awaiting) do
            settle(true, TRUE)
        end
        awaiting = {}
    end, 'connect')
end)

--[[ The exports ]]

local MySQL = {}

MySQL.isReady = function()
    return ready
end

MySQL.awaitConnection = function()
    return promise(function(settle)
        if ready then
            settle(true, TRUE)
        else
            awaiting[#awaiting + 1] = settle
        end
    end)
end

-- An export of a kind of query, as oxmysql's rawQuery runs them.
local function query(kind)
    return function(sql, parameters, cb, invokingResource, isPromise)
        local callback = (isFunction(cb) and cb) or (isFunction(parameters) and parameters) or nil
        start(callback, 'query', kind, invokingResource or GetInvokingResource(), sql, parameters, callback ~= nil, isPromise)
    end
end

MySQL.query = query(nil)
MySQL.single = query('single')
MySQL.scalar = query('scalar')
MySQL.update = query('update')
MySQL.insert = query('insert')

MySQL.transaction = function(queries, parameters, cb, invokingResource, isPromise)
    local callback = (isFunction(cb) and cb) or (isFunction(parameters) and parameters) or nil
    start(callback, 'transaction', invokingResource or GetInvokingResource(), queries, parameters, callback ~= nil, isPromise)
end

-- The exports of prepared statements, which prepare unpacks as rawExecute does not.
local function execute(unpack)
    return function(sql, parameters, cb, invokingResource, isPromise)
        local callback = (isFunction(cb) and cb) or (isFunction(parameters) and parameters) or nil
        start(callback, 'execute', invokingResource or GetInvokingResource(), sql, parameters, callback ~= nil, isPromise, unpack)
    end
end

MySQL.prepare = execute(true)
MySQL.rawExecute = execute(false)

-- Runs a transaction that a function of the caller gives the queries of,
-- with a function that runs them, as oxmysql's startTransaction does: it
-- commits unless the function gives false, fails or takes over 30 seconds.
MySQL.startTransaction = function(transactions, invokingResource)
    invokingResource = invokingResource or GetInvokingResource()
    return promise(function(settle)
        start(packedCallback(function(begun, packed)
            if not begun then
                settle(true, msgpack_pack(false))
                return
            end
            local transaction = msgpack_unpack(packed)
            local closed = false
            Citizen.SetTimeout(30000, function()
                closed = true
            end)
            local function runQuery(sql, values)
                return promise(function(settleQuery)
                    start(packedCallback(settleQuery), 'transactionQuery', transaction, closed, sql, values)
                end)
            end
            Citizen.CreateThread(function()
                local ok, commit = pcall(transactions, runQuery)
                local failure
                if not ok then
                    failure = tostring(commit)
                elseif closed then
                    failure = 'Transaction has timed out after 30 seconds.'
                end
                closed = true
                start(packedCallback(function(ended, response)
                    settle(true, ended and response or msgpack_pack(nil))
                end), 'end', transaction, commit ~= false, failure)
            end)
        end), 'begin', invokingResource)
    end)
end

MySQL.store = function(sql, cb)
    if not isFunction(cb) then
        error('cb is not a function', 0)
    end
    cb(sql)
end

MySQL.execute = MySQL.query
MySQL.fetch = MySQL.query

-- An export of oxmysql's as a promise, as its _async and Sync exports are.
local function async(exported)
    return function(sql, parameters, invokingResource)
        invokingResource = invokingResource or GetInvokingResource()
        return promise(function(settle)
            exported(sql, parameters or {}, packedCallback(settle), invokingResource, true)
        end)
    end
end

-- The names oxmysql gives its exports as those of ghmattimysql and mysql-async.
local ghmattimysql = { query = 'execute', scalar = 'scalar', transaction = 'transaction', store = 'store' }
local mysqlAsync = {
    update = 'mysql_execute',
    insert = 'mysql_insert',
    query = 'mysql_fetch_all',
    scalar = 'mysql_fetch_scalar',
    transaction = 'mysql_transaction',
    store = 'mysql_store',
}

local function provide(resource, name, fn)
    AddEventHandler(('__cfx_export_%s_%s'):format(resource, name), function(setCB)
        setCB(fn)
    end)
end

for _, name in ipairs({
    'isReady',
    'awaitConnection',
    'query',
    'single',
    'scalar',
    'update',
    'insert',
    'transaction',
    'startTransaction',
    'prepare',
    'rawExecute',
    'store',
    'execute',
    'fetch',
}) do
    local exported = MySQL[name]
    local asynchronous = async(exported)
    exports(name, exported)
    exports(name .. '_async', asynchronous)
    exports(name .. 'Sync', asynchronous)
    if ghmattimysql[name] then
        provide('ghmattimysql', ghmattimysql[name], exported)
        provide('ghmattimysql', ghmattimysql[name] .. 'Sync', asynchronous)
    end
    if mysqlAsync[name] then
        provide('mysql-async', mysqlAsync[name], exported)
    end
end
