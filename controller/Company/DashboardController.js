const mongoose = require('mongoose')

// Adjust these paths / file names to your project
const Lead = require('../../model/Leads')
const FollowUp = require('../../model/FollowUp')
const Proposal = require('../../model/Proposal')
const Contract = require('../../model/Contract')
const Payment = require('../../model/Payment')
const Property = require('../../model/Property')
const LeadStatus = require('../../model/LeadStatus')
const LeadSource = require('../../model/LeadSource') // must register as 'lead_source'
const {
    errorResponse,
    successResponse
} = require('../../util/response')

/* Models I haven't seen are read from the mongoose registry by name.
   They only need to be loaded somewhere in the app (or require them here). */
const M = name => mongoose.models[name]

const TZ = 'Asia/Kolkata'

/* TODO: multi-tenant scope. Leave {} if one company owns everything,
   otherwise e.g. { branch_id: { $in: userBranchIds } } or { created_by: req.userId }.
   Applied to Lead / Proposal queries. Property has no branch_id, so it has its own scope. */
const scope = {}
const propertyScope = {}

/* -------------------------------- helpers -------------------------------- */

const round1 = n => Math.round((n + Number.EPSILON) * 10) / 10

const toDate = v => {
    if (!v) return null

    const d = new Date(v)

    return isNaN(d.getTime()) ? null : d
}

const monthKey = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`

// % change; null when there is no previous value to compare against
const pctChange = (cur, prev) => (!prev ? (cur ? null : 0) : round1(((cur - prev) / prev) * 100))
const kpi = (value, delta = null) => ({
    value,
    delta
})

const buildMonths = (n = 6) => {
    const now = new Date()

    return Array.from({
        length: n
    }, (_, i) => {
        const start = new Date(now.getFullYear(), now.getMonth() - (n - 1 - i), 1)
        const end = new Date(start.getFullYear(), start.getMonth() + 1, 1)

        return {
            start,
            end,
            key: monthKey(start),
            label: start.toLocaleString('en-US', {
                month: 'short'
            })
        }
    })
}

// one number per month (count, or sum of sumField)
const monthlySeries = async (Model, dateField, match, months, sumField) => {
    const rows = await Model.aggregate([{
            $match: {
                ...match,
                [dateField]: {
                    $gte: months[0].start,
                    $lt: months[months.length - 1].end
                }
            }
        },
        {
            $group: {
                _id: {
                    $dateToString: {
                        format: '%Y-%m',
                        date: `$${dateField}`,
                        timezone: TZ
                    }
                },
                total: {
                    $sum: sumField ? `$${sumField}` : 1
                }
            }
        }
    ])

    const map = Object.fromEntries(rows.map(r => [r._id, r.total]))

    return months.map(m => map[m.key] || 0)
}

const idsByName = (list, re) => list.filter(s => re.test(s.name || '')).map(s => s._id)

const personName = u =>
    u?.name || u?.full_name || [u?.first_name, u?.last_name].filter(Boolean).join(' ') || u?.email || 'Unknown'

/* -------------------------------- handler -------------------------------- */

exports.getDashboardDataAPI = async (req, res, next) => {
    try {
        const now = new Date()
        const months = buildMonths(6)
        const cur = months[months.length - 1]
        const prev = months[months.length - 2]
        const windowFrom = months[0].start
        const windowTo = cur.end
        const inMonth = m => ({
            $gte: m.start,
            $lt: m.end
        })

        const startOfToday = new Date(now)

        startOfToday.setHours(0, 0, 0, 0)

        const endOfToday = new Date(now)

        endOfToday.setHours(23, 59, 59, 999)

        const Users = M('users')
        const Branch = M('Branch')

        /* ---- classify leads by status name ---- */
        const statuses = await LeadStatus.find().select('name').lean()
        const qualifiedIds = idsByName(statuses, /qualif/i)
        const hotIds = idsByName(statuses, /hot/i)
        const visitIds = idsByName(statuses, /visit/i)

        const qualifiedFilter = {
            status_id: {
                $in: qualifiedIds
            }
        }
        const hotFilter = {
            $or: [{
                status_id: {
                    $in: hotIds
                }
            }, {
                priority_id: /high|hot/i
            }]
        }
        const visitFilter = {
            status_id: {
                $in: visitIds
            }
        }

        const leadsIn = (m, extra = {}) => Lead.countDocuments({
            ...scope,
            ...extra,
            created_at: inMonth(m)
        })

        /* ---- run all independent queries together ---- */
        const [
            leadsCur,
            leadsPrev,
            qualCur,
            qualPrev,
            hotCur,
            hotPrev,
            visitCur,
            visitPrev,
            followUpsDue,
            meetingsToday,
            proposalsCur,
            proposalsPrev,
            leadSeries,
            convertedSeries,
            revenueSeries,
            newMemberSeries,
            applicationSeries,
            approvedContracts,
            paidByContract,
            propertyDocs,
            funnelLeads,
            funnelQualified,
            funnelVisits,
            funnelProposalLeads,
            funnelApplications,
            funnelMembers,
            sourceRows,
            salesRows,
            branchRows
        ] = await Promise.all([
            leadsIn(cur),
            leadsIn(prev),
            leadsIn(cur, qualifiedFilter),
            leadsIn(prev, qualifiedFilter),
            leadsIn(cur, hotFilter),
            leadsIn(prev, hotFilter),
            leadsIn(cur, visitFilter),
            leadsIn(prev, visitFilter),

            FollowUp.countDocuments({
                status: 'in_progress',
                follow_up_date: {
                    $lte: endOfToday
                }
            }),
            FollowUp.countDocuments({
                follow_up_type: 'meetings',
                follow_up_date: {
                    $gte: startOfToday,
                    $lte: endOfToday
                }
            }),

            Proposal.countDocuments({
                ...scope,
                sent_at: inMonth(cur)
            }),
            Proposal.countDocuments({
                ...scope,
                sent_at: inMonth(prev)
            }),

            monthlySeries(Lead, 'created_at', scope, months),
            monthlySeries(Lead, 'converted_at', {
                ...scope,
                is_converted: true
            }, months),
            monthlySeries(Payment, 'payment_date', {
                status: {
                    $ne: 'Unpaid'
                }
            }, months, 'total_payment_amount'),
            monthlySeries(Contract, 'createdAt', {
                status: 'Approved'
            }, months),
            monthlySeries(Contract, 'createdAt', {
                status: 'Draft'
            }, months),

            Contract.find({
                status: 'Approved'
            }).select('tenant properties start end value').lean(),
            Payment.aggregate([{
                    $match: {
                        status: {
                            $ne: 'Unpaid'
                        }
                    }
                },
                {
                    $group: {
                        _id: '$contract_id',
                        paid: {
                            $sum: '$total_payment_amount'
                        }
                    }
                }
            ]),

            Property.find(propertyScope).select('type category').populate('type', 'name').populate('category', 'name').lean(),

            // funnel (last 6 months)
            Lead.countDocuments({
                ...scope,
                created_at: {
                    $gte: windowFrom,
                    $lt: windowTo
                }
            }),
            Lead.countDocuments({
                ...scope,
                created_at: {
                    $gte: windowFrom,
                    $lt: windowTo
                },
                $or: [{
                    status_id: {
                        $in: qualifiedIds
                    }
                }, {
                    is_converted: true
                }]
            }),
            Lead.countDocuments({
                ...scope,
                created_at: {
                    $gte: windowFrom,
                    $lt: windowTo
                },
                ...visitFilter
            }),
            Proposal.distinct('lead_id', {
                ...scope,
                created_at: {
                    $gte: windowFrom,
                    $lt: windowTo
                },
                lead_id: {
                    $ne: null
                }
            }),
            Contract.countDocuments({
                createdAt: {
                    $gte: windowFrom,
                    $lt: windowTo
                }
            }),
            Lead.countDocuments({
                ...scope,
                created_at: {
                    $gte: windowFrom,
                    $lt: windowTo
                },
                is_converted: true
            }),

            // lead sources (last 6 months)
            Lead.aggregate([{
                    $match: {
                        ...scope,
                        created_at: {
                            $gte: windowFrom,
                            $lt: windowTo
                        }
                    }
                },
                {
                    $group: {
                        _id: '$source_id',
                        count: {
                            $sum: 1
                        }
                    }
                },
                {
                    $sort: {
                        count: -1
                    }
                }
            ]),

            // salespeople (this month)
            Lead.aggregate([{
                    $match: {
                        ...scope,
                        created_at: inMonth(cur),
                        assigned_to: {
                            $ne: null
                        }
                    }
                },
                {
                    $group: {
                        _id: '$assigned_to',
                        leads: {
                            $sum: 1
                        },
                        closed: {
                            $sum: {
                                $cond: ['$is_converted', 1, 0]
                            }
                        }
                    }
                },
                {
                    $sort: {
                        closed: -1,
                        leads: -1
                    }
                },
                {
                    $limit: 5
                }
            ]),

            // branches (last 6 months)
            Lead.aggregate([{
                    $match: {
                        ...scope,
                        created_at: {
                            $gte: windowFrom,
                            $lt: windowTo
                        },
                        branch_id: {
                            $ne: null
                        }
                    }
                },
                {
                    $group: {
                        _id: '$branch_id',
                        leads: {
                            $sum: 1
                        },
                        converted: {
                            $sum: {
                                $cond: ['$is_converted', 1, 0]
                            }
                        }
                    }
                },
                {
                    $sort: {
                        leads: -1
                    }
                },
                {
                    $limit: 6
                }
            ])
        ])

        /* ---- contracts: memberships, occupancy, renewals ---- */
        const contracts = approvedContracts.map(c => ({
            _id: String(c._id),
            tenant: String(c.tenant || ''),
            properties: (c.properties || []).map(String),
            start: toDate(c.start),
            end: toDate(c.end),
            value: c.value || 0
        }))

        const isActiveAt = (c, t) => c.start && c.end && c.start <= t && c.end >= t

        const byTenant = {}

        contracts.forEach(c => {
            if (!c.tenant) return

            if (!byTenant[c.tenant]) byTenant[c.tenant] = []

            byTenant[c.tenant].push(c)
        })

        // renewed = the same tenant has a later contract
        const hasRenewal = c =>
            !!c.tenant && (byTenant[c.tenant] || []).some(o => o._id !== c._id && o.start && c.start && o.start > c.start)

        const snapshotAt = t => {
            const active = contracts.filter(c => isActiveAt(c, t))
            const props = new Set(active.flatMap(c => c.properties))

            return {
                members: active.length,
                occupied: props.size,
                occupiedIds: [...props]
            }
        }

        const snapshots = months.map(m => snapshotAt(new Date(Math.min(m.end.getTime() - 1, now.getTime()))))
        const snapNow = snapshots[snapshots.length - 1]
        const snapPrev = snapshots[snapshots.length - 2]

        const in30 = new Date(now.getTime() + 30 * 86400000)
        const expiring = contracts.filter(c => c.end && c.end >= now && c.end <= in30)
        const renewalsDue = expiring.filter(c => !hasRenewal(c))

        const renewed = months.map(() => 0)
        const lapsed = months.map(() => 0)

        contracts.forEach(c => {
            if (!c.end) return

            const i = months.findIndex(m => c.end >= m.start && c.end < m.end)

            if (i === -1) return

            if (hasRenewal(c)) renewed[i] += 1
            else if (c.end < now) lapsed[i] += 1
        })

        /* ---- properties: desks / private offices ---- */
        // classify each property from its type or category name
        const kindOf = p => {
            const label = `${p.type?.name || ''} ${p.category?.name || ''}`

            if (/desk|seat|hot/i.test(label)) return 'desk'
            if (/office|cabin|suite/i.test(label)) return 'office'

            return 'other'
        }

        const kindById = {}
        const totals = {
            desk: 0,
            office: 0,
            other: 0
        }

        propertyDocs.forEach(p => {
            const k = kindOf(p)

            kindById[String(p._id)] = k
            totals[k] += 1
        })

        const totalProperties = propertyDocs.length
        const occupiedOf = (snap, kind) => snap.occupiedIds.filter(id => kindById[id] === kind).length

        const occupiedDesks = occupiedOf(snapNow, 'desk')
        const occupiedOffices = occupiedOf(snapNow, 'office')

        const occupancyPct = occ => (totalProperties ? round1((occ / totalProperties) * 100) : 0)

        /* ---- pending payments = approved contract value - collected ---- */
        const paidMap = Object.fromEntries(paidByContract.map(p => [String(p._id), p.paid]))
        const pendingPayments = contracts.reduce((s, c) => s + Math.max(c.value - (paidMap[c._id] || 0), 0), 0)

        /* ---- lead sources with names (merged by name) ---- */
        const sourceNames = {}

        if (sourceRows.length) {
            const docs = await LeadSource.find({
                    _id: {
                        $in: sourceRows.map(r => r._id).filter(Boolean)
                    }
                })
                .select('name')
                .lean()

            docs.forEach(d => (sourceNames[String(d._id)] = d.name))
        }

        const named = {}

        sourceRows.forEach(r => {
            const name = (r._id && sourceNames[String(r._id)]) || 'Unknown'

            named[name] = (named[name] || 0) + r.count
        })

        const sortedSources = Object.entries(named)
            .map(([name, count]) => ({
                name,
                count
            }))
            .sort((a, b) => b.count - a.count)

        const topSources = sortedSources.slice(0, 5)
        const restCount = sortedSources.slice(5).reduce((s, r) => s + r.count, 0)
        const totalSourceLeads = sortedSources.reduce((s, r) => s + r.count, 0)

        const leadSources = [...topSources, ...(restCount ? [{
            name: 'Others',
            count: restCount
        }] : [])].map(s => ({
            ...s,
            value: totalSourceLeads ? round1((s.count / totalSourceLeads) * 100) : 0
        }))

        /* ---- salespeople ---- */
        const userDocs =
            Users && salesRows.length ?
            await Users.find({
                _id: {
                    $in: salesRows.map(r => r._id)
                }
            })
            .select('name full_name first_name last_name email')
            .lean() :
            []

        const userMap = Object.fromEntries(userDocs.map(u => [String(u._id), u]))

        const salespeople = salesRows.map(r => ({
            name: personName(userMap[String(r._id)]),
            closed: r.closed,
            leads: r.leads
        }))

        /* ---- locations ---- */
        const branchDocs =
            Branch && branchRows.length ?
            await Branch.find({
                _id: {
                    $in: branchRows.map(r => r._id)
                }
            })
            .select('name title')
            .lean() :
            []

        const branchMap = Object.fromEntries(branchDocs.map(b => [String(b._id), b.name || b.title]))

        const locations = branchRows.map(r => ({
            name: branchMap[String(r._id)] || 'Unknown branch',
            leads: r.leads,
            converted: r.converted,
            conversion: r.leads ? round1((r.converted / r.leads) * 100) : 0
        }))

        /* ---- conversion trend ---- */
        const conversionTrend = months.map((_, i) => (leadSeries[i] ? round1((convertedSeries[i] / leadSeries[i]) * 100) : 0))

        const last = months.length - 1

        const data = {
            period: {
                label: cur.start.toLocaleString('en-US', {
                    month: 'long',
                    year: 'numeric'
                }),
                months: months.map(m => m.label)
            },

            kpis: {
                leads: {
                    newLeads: kpi(leadsCur, pctChange(leadsCur, leadsPrev)),
                    qualifiedLeads: kpi(qualCur, pctChange(qualCur, qualPrev)),
                    hotLeads: kpi(hotCur, pctChange(hotCur, hotPrev)),
                    followUpsDue: kpi(followUpsDue),
                    meetingsToday: kpi(meetingsToday),
                    visits: kpi(visitCur, pctChange(visitCur, visitPrev)),
                    proposalsSent: kpi(proposalsCur, pctChange(proposalsCur, proposalsPrev)),
                    applications: kpi(applicationSeries[last], pctChange(applicationSeries[last], applicationSeries[last - 1]))
                },
                members: {
                    activeMembers: kpi(snapNow.members, pctChange(snapNow.members, snapPrev.members)),
                    newMemberships: kpi(newMemberSeries[last], pctChange(newMemberSeries[last], newMemberSeries[last - 1])),
                    expiringMemberships: kpi(expiring.length),
                    renewalsDue: kpi(renewalsDue.length)
                },
                business: {
                    pendingPayments: kpi(Math.round(pendingPayments)),
                    monthlyRevenue: kpi(
                        Math.round(revenueSeries[last]),
                        pctChange(revenueSeries[last], revenueSeries[last - 1])
                    ),
                    occupancy: kpi(
                        occupancyPct(snapNow.occupied),
                        round1(occupancyPct(snapNow.occupied) - occupancyPct(snapPrev.occupied))
                    ),
                    availableDesks: kpi(Math.max(totals.desk - occupiedDesks, 0)),
                    availablePrivateOffices: kpi(Math.max(totals.office - occupiedOffices, 0))
                }
            },

            revenueTrend: revenueSeries.map(Math.round),
            conversionTrend,
            occupancyTrend: snapshots.map(s => occupancyPct(s.occupied)),
            membershipTrend: snapshots.map(s => s.members),
            renewalTrend: {
                renewed,
                lapsed
            },

            funnel: [{
                    stage: 'Leads',
                    value: funnelLeads
                },
                {
                    stage: 'Qualified',
                    value: funnelQualified
                },
                {
                    stage: 'Visits',
                    value: funnelVisits
                },
                {
                    stage: 'Proposals',
                    value: funnelProposalLeads.length
                },
                {
                    stage: 'Applications',
                    value: funnelApplications
                },
                {
                    stage: 'Members',
                    value: funnelMembers
                }
            ],

            leadSources,
            totalSourceLeads,
            salespeople,
            locations
        }

        return successResponse(res, 'Dashboard data fetched successfully', data)
    } catch (error) {
        next(error)
    }
}