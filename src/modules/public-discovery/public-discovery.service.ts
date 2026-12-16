import { Injectable, Optional } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AvailabilityService } from '../scheduling/availability.service';
import { PublicDiscoveryAccessService } from './public-discovery-access.service';

import { ClinicFactsService } from './clinic-facts';
import { ClinicDirectoryService } from './clinic-directory';
import { PublicMediaResolver } from './public-media-resolver';
export {
  eligibleClinic,
  type CatalogNames,
  queryCatalogNames,
  MAX_PUBLIC_PAGE,
  clampPublicPage,
} from './public-discovery.shared';

/**
 * Public (anonymous) clinic discovery for the website chat widget.
 *
 * READ-ONLY, cross-tenant, and STRICTLY limited to public marketing fields of
 * APPROVED + active + opted-in clinics (name/slug/logo, branch name/city/address,
 * service names/prices, doctor titles). It never exposes private tenant data
 * (patients, finance, settings, contacts) and never mutates anything — so it is
 * safe to serve unauthenticated.
 *
 * SOFT DELETES: every query here is raw SQL, so TypeORM's automatic
 * `deleted_at IS NULL` filter does NOT apply. Each one therefore spells the
 * predicate out. Missing it previously published soft-deleted branches,
 * discontinued services at stale prices, and departed staff members' real names
 * to anonymous callers.
 *
 * Audit P-02: a façade. The work is split over `ClinicDirectoryService` (the
 * cross-clinic directory), `ClinicFactsService` (one clinic's facts) and
 * `PublicMediaResolver`; each method here delegates with the same signature.
 */
@Injectable()
export class PublicDiscoveryService {
  private readonly facts: ClinicFactsService;
  private readonly directory: ClinicDirectoryService;
  private readonly media: PublicMediaResolver;

  constructor(
    private readonly dataSource: DataSource,
    private readonly availability: AvailabilityService,
    /**
     * Re-checks the REAL access decision for the one clinic a page or booking is about, so direct
     * access to a locked clinic never waits on the eligibility table. Optional so unit tests that
     * construct the service without billing keep working.
     */
    @Optional() private readonly clinicAccess?: PublicDiscoveryAccessService,
  ) {
    this.facts = new ClinicFactsService(this.dataSource, this.availability);
    this.directory = new ClinicDirectoryService(
      this.dataSource,
      this.facts,
      this.clinicAccess,
    );
    this.media = new PublicMediaResolver(this.dataSource);
  }

  isClinicBookingOpen(
    ...args: Parameters<ClinicDirectoryService['isClinicBookingOpen']>
  ): ReturnType<ClinicDirectoryService['isClinicBookingOpen']> {
    return this.directory.isClinicBookingOpen(...args);
  }

  listCities(
    ...args: Parameters<ClinicDirectoryService['listCities']>
  ): ReturnType<ClinicDirectoryService['listCities']> {
    return this.directory.listCities(...args);
  }

  cityCoverage(
    ...args: Parameters<ClinicDirectoryService['cityCoverage']>
  ): ReturnType<ClinicDirectoryService['cityCoverage']> {
    return this.directory.cityCoverage(...args);
  }

  findCity(
    ...args: Parameters<ClinicDirectoryService['findCity']>
  ): ReturnType<ClinicDirectoryService['findCity']> {
    return this.directory.findCity(...args);
  }

  searchClinics(
    ...args: Parameters<ClinicDirectoryService['searchClinics']>
  ): ReturnType<ClinicDirectoryService['searchClinics']> {
    return this.directory.searchClinics(...args);
  }

  clinicDetail(
    ...args: Parameters<ClinicDirectoryService['clinicDetail']>
  ): ReturnType<ClinicDirectoryService['clinicDetail']> {
    return this.directory.clinicDetail(...args);
  }

  marketplaceClinicDetail(
    ...args: Parameters<ClinicDirectoryService['marketplaceClinicDetail']>
  ): ReturnType<ClinicDirectoryService['marketplaceClinicDetail']> {
    return this.directory.marketplaceClinicDetail(...args);
  }

  listBranchServices(
    ...args: Parameters<ClinicFactsService['listBranchServices']>
  ): ReturnType<ClinicFactsService['listBranchServices']> {
    return this.facts.listBranchServices(...args);
  }

  listBranchBookableCatalog(
    ...args: Parameters<ClinicFactsService['listBranchBookableCatalog']>
  ): ReturnType<ClinicFactsService['listBranchBookableCatalog']> {
    return this.facts.listBranchBookableCatalog(...args);
  }

  serviceSelection(
    ...args: Parameters<ClinicFactsService['serviceSelection']>
  ): ReturnType<ClinicFactsService['serviceSelection']> {
    return this.facts.serviceSelection(...args);
  }

  listBranchDoctors(
    ...args: Parameters<ClinicFactsService['listBranchDoctors']>
  ): ReturnType<ClinicFactsService['listBranchDoctors']> {
    return this.facts.listBranchDoctors(...args);
  }

  listProviderClassificationNames(
    ...args: Parameters<ClinicFactsService['listProviderClassificationNames']>
  ): ReturnType<ClinicFactsService['listProviderClassificationNames']> {
    return this.facts.listProviderClassificationNames(...args);
  }

  listTenantDoctors(
    ...args: Parameters<ClinicFactsService['listTenantDoctors']>
  ): ReturnType<ClinicFactsService['listTenantDoctors']> {
    return this.facts.listTenantDoctors(...args);
  }

  catalogNames(
    ...args: Parameters<ClinicFactsService['catalogNames']>
  ): ReturnType<ClinicFactsService['catalogNames']> {
    return this.facts.catalogNames(...args);
  }

  clinicDataSummary(
    ...args: Parameters<ClinicFactsService['clinicDataSummary']>
  ): ReturnType<ClinicFactsService['clinicDataSummary']> {
    return this.facts.clinicDataSummary(...args);
  }

  listTenantServices(
    ...args: Parameters<ClinicFactsService['listTenantServices']>
  ): ReturnType<ClinicFactsService['listTenantServices']> {
    return this.facts.listTenantServices(...args);
  }

  publicAvailability(
    ...args: Parameters<ClinicFactsService['publicAvailability']>
  ): ReturnType<ClinicFactsService['publicAvailability']> {
    return this.facts.publicAvailability(...args);
  }

  branchInfo(
    ...args: Parameters<ClinicFactsService['branchInfo']>
  ): ReturnType<ClinicFactsService['branchInfo']> {
    return this.facts.branchInfo(...args);
  }

  doctorSchedule(
    ...args: Parameters<ClinicFactsService['doctorSchedule']>
  ): ReturnType<ClinicFactsService['doctorSchedule']> {
    return this.facts.doctorSchedule(...args);
  }

  listSpecialties(
    ...args: Parameters<ClinicDirectoryService['listSpecialties']>
  ): ReturnType<ClinicDirectoryService['listSpecialties']> {
    return this.directory.listSpecialties(...args);
  }

  listCategories(
    ...args: Parameters<ClinicDirectoryService['listCategories']>
  ): ReturnType<ClinicDirectoryService['listCategories']> {
    return this.directory.listCategories(...args);
  }

  specialtyDetail(
    ...args: Parameters<ClinicDirectoryService['specialtyDetail']>
  ): ReturnType<ClinicDirectoryService['specialtyDetail']> {
    return this.directory.specialtyDetail(...args);
  }

  searchDoctors(
    ...args: Parameters<ClinicDirectoryService['searchDoctors']>
  ): ReturnType<ClinicDirectoryService['searchDoctors']> {
    return this.directory.searchDoctors(...args);
  }

  doctorDetail(
    ...args: Parameters<ClinicDirectoryService['doctorDetail']>
  ): ReturnType<ClinicDirectoryService['doctorDetail']> {
    return this.directory.doctorDetail(...args);
  }

  searchServices(
    ...args: Parameters<ClinicDirectoryService['searchServices']>
  ): ReturnType<ClinicDirectoryService['searchServices']> {
    return this.directory.searchServices(...args);
  }

  serviceDetail(
    ...args: Parameters<ClinicDirectoryService['serviceDetail']>
  ): ReturnType<ClinicDirectoryService['serviceDetail']> {
    return this.directory.serviceDetail(...args);
  }

  resolveDoctorAvatarSource(
    ...args: Parameters<PublicMediaResolver['resolveDoctorAvatarSource']>
  ): ReturnType<PublicMediaResolver['resolveDoctorAvatarSource']> {
    return this.media.resolveDoctorAvatarSource(...args);
  }

  resolveClinicLogoSource(
    ...args: Parameters<PublicMediaResolver['resolveClinicLogoSource']>
  ): ReturnType<PublicMediaResolver['resolveClinicLogoSource']> {
    return this.media.resolveClinicLogoSource(...args);
  }

  resolveClinicCoverSource(
    ...args: Parameters<PublicMediaResolver['resolveClinicCoverSource']>
  ): ReturnType<PublicMediaResolver['resolveClinicCoverSource']> {
    return this.media.resolveClinicCoverSource(...args);
  }
}
