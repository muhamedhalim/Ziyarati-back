import { ProfessionalTitle } from '../../entities/Staff/professional-title.enum';

/**
 * Swagger response schemas shared by the staff controllers (`StaffController`
 * and its sub-resource controllers). Documentation only: nothing here is
 * validated at runtime.
 */

export const S_ERROR = {
  type: 'object',
  properties: {
    statusCode: { type: 'number' },
    errorCode: { type: 'string' },
    message: { type: 'string' },
    requestId: { type: 'string', format: 'uuid' },
    timestamp: { type: 'string', format: 'date-time' },
  },
};

export const S_STAFF = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    is_medical_provider: { type: 'boolean', example: true },
    professional_title: {
      type: 'string',
      nullable: true,
      enum: Object.values(ProfessionalTitle),
    },
    classifications: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          name: { type: 'string' },
          parent_id: { type: 'string', format: 'uuid', nullable: true },
          parent_name: { type: 'string', nullable: true },
        },
      },
    },
    bio: { type: 'string', nullable: true },
    avatar_url: {
      type: 'string',
      nullable: true,
      description:
        'Short-lived signed URL when an avatar was uploaded via `POST /uploads`; re-fetch the resource once it expires.',
    },
    booking_buffer_minutes: {
      type: 'number',
      example: 0,
      deprecated: true,
      description:
        'Deprecated, always ignored. Appointment spacing comes from service duration.',
    },
    is_available_for_booking: { type: 'boolean', example: true },
    role: {
      type: 'object',
      nullable: true,
      description:
        "The linked account's currently held role (null if it holds zero or more than one).",
      properties: {
        id: { type: 'string', format: 'uuid' },
        slug: { type: 'string', example: 'doctor' },
        name: { type: 'string', example: 'Doctor' },
        isCustom: {
          type: 'boolean',
          description: 'True for a synthesized "Other" role.',
        },
        permissionSlugs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Present only when isCustom is true.',
        },
      },
    },
    user: {
      type: 'object',
      properties: {
        id: { type: 'string', format: 'uuid' },
        full_name: { type: 'string', example: 'Dr. Ahmed Hassan' },
        email: { type: 'string', nullable: true },
      },
    },
    staffServices: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          service: {
            type: 'object',
            properties: {
              id: { type: 'string', format: 'uuid' },
              name: { type: 'string' },
            },
          },
        },
      },
    },
    created_at: { type: 'string', format: 'date-time' },
  },
};

export const S_STAFF_LIST = {
  type: 'object',
  properties: {
    data: { type: 'array', items: S_STAFF },
    total: { type: 'number', example: 23 },
    page: { type: 'number', example: 1 },
    limit: { type: 'number', example: 20 },
  },
};

export const S_STAFF_WITH_CREDENTIALS = {
  type: 'object',
  properties: {
    profile: S_STAFF,
    temporaryPassword: {
      type: 'string',
      description:
        'Generated once — never retrievable again. Share it with the new staff member out of band.',
      example: 'aZ3f9Qk2mN7p',
    },
  },
};

/** Local 'HH:MM' windows. */
const S_HHMM_WINDOWS = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      start: { type: 'string', example: '09:00' },
      end: { type: 'string', example: '13:00' },
    },
  },
};

export const S_SCHEDULE = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    day_of_week: {
      type: 'number',
      example: 1,
      description: '0=Sunday … 6=Saturday',
    },
    start_time: { type: 'string', example: '09:00' },
    end_time: { type: 'string', example: '13:00' },
    is_active: { type: 'boolean', example: true },
    bookable_windows: {
      ...S_HHMM_WINDOWS,
      description:
        "List responses only: the part of the shift inside the branch's opening hours, which is what booking offers. Empty = nothing bookable.",
    },
    branch: {
      type: 'object',
      properties: {
        id: { type: 'string', format: 'uuid' },
        name: { type: 'string' },
      },
    },
  },
};

export const S_TIME_OFF = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    start_date: { type: 'string', format: 'date' },
    end_date: { type: 'string', format: 'date' },
    reason: { type: 'string', nullable: true },
    created_at: { type: 'string', format: 'date-time' },
  },
};

export const S_COMMISSION = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    commission_type: {
      type: 'string',
      enum: ['PERCENT', 'FIXED'],
      example: 'PERCENT',
    },
    commission_value: { type: 'number', example: 15 },
    service: {
      type: 'object',
      nullable: true,
      properties: {
        id: { type: 'string', format: 'uuid' },
        name: { type: 'string' },
      },
    },
    created_at: { type: 'string', format: 'date-time' },
  },
};

export const S_COMMISSION_SUMMARY = {
  type: 'object',
  properties: {
    staffId: { type: 'string', format: 'uuid' },
    from: { type: 'string', format: 'date-time' },
    to: { type: 'string', format: 'date-time' },
    appointmentsCount: { type: 'number', example: 42 },
    totalBaseAmount: { type: 'number', example: 12600.0 },
    totalCommission: { type: 'number', example: 1890.0 },
    breakdown: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          serviceId: { type: 'string', format: 'uuid' },
          serviceName: { type: 'string' },
          count: { type: 'number' },
          base: { type: 'number' },
          commission: { type: 'number' },
        },
      },
    },
    rulesApplied: { type: 'number', example: 3 },
  },
};

export const S_RATING_LIST = {
  type: 'object',
  properties: {
    staffId: { type: 'string', format: 'uuid' },
    count: { type: 'number', example: 18 },
    average: { type: 'number', example: 4.6 },
    data: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          rating: { type: 'number', example: 5 },
          comment: { type: 'string', nullable: true },
          customer: {
            type: 'object',
            nullable: true,
            properties: { id: { type: 'string', format: 'uuid' } },
          },
          appointment: {
            type: 'object',
            nullable: true,
            properties: { id: { type: 'string', format: 'uuid' } },
          },
          created_at: { type: 'string', format: 'date-time' },
        },
      },
    },
  },
};

export const S_AVAILABILITY = {
  type: 'object',
  properties: {
    date: { type: 'string', format: 'date', example: '2026-06-15' },
    branchId: { type: 'string', format: 'uuid' },
    dayOfWeek: { type: 'number', example: 1 },
    open: { type: 'boolean', example: true },
    branchHours: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          start: { type: 'string', example: '08:00' },
          end: { type: 'string', example: '18:00' },
        },
      },
    },
    staff: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          staffId: { type: 'string', format: 'uuid' },
          professionalTitle: { type: 'string', nullable: true },
          name: { type: 'string', nullable: true },
          shifts: {
            type: 'array',
            description: 'One entry per shift, as entered.',
            items: {
              type: 'object',
              properties: {
                start: { type: 'string', example: '09:00' },
                end: { type: 'string', example: '21:00' },
                windows: S_HHMM_WINDOWS,
              },
            },
          },
          windows: S_HHMM_WINDOWS,
        },
      },
    },
  },
};
