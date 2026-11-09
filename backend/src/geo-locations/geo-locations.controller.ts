import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  UseGuards,
  ParseUUIDPipe,
  ParseEnumPipe,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiQuery } from '@nestjs/swagger';
import { GeoLocationsService } from './geo-locations.service';
import { CreateGeoLocationDto, UpdateGeoLocationDto } from './dto/geo-location.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AccessGuard } from '../auth/guards/access.guard';
import { GlobalAdminGuard } from '../auth/guards/global-admin.guard';
import { Permissions } from '../common/decorators/permissions.decorator';
import { GeoLocationType } from './entities/geo-location.entity';

@ApiTags('Geo Locations')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, AccessGuard)
@Controller('geo-locations')
export class GeoLocationsController {
  constructor(private readonly geoService: GeoLocationsService) {}

  // Writes are admin-tier (GlobalAdminGuard, same pattern as the global fee
  // catalog): the geo hierarchy is shared reference data that every tenant's
  // user profiles point at — a school-level custom role granted the coarse
  // geo-locations:update/delete permission must not be able to rename or
  // soft-delete entries other tenants depend on. Reads stay open (no PII).
  @Post()
  @Permissions({ module: 'geo-locations', action: 'create' })
  @UseGuards(GlobalAdminGuard)
  @ApiOperation({ summary: 'Create a geo location (admin)' })
  create(@Body() dto: CreateGeoLocationDto) {
    return this.geoService.create(dto);
  }

  @Get()
  @ApiOperation({ summary: 'Get all geo locations with optional filters' })
  @ApiQuery({ name: 'type', required: false, enum: GeoLocationType })
  @ApiQuery({ name: 'parentId', required: false })
  findAll(
    @Query('type', new ParseEnumPipe(GeoLocationType, { optional: true })) type?: GeoLocationType,
    @Query('parentId', new ParseUUIDPipe({ optional: true })) parentId?: string,
  ) {
    return this.geoService.findAll(type, parentId);
  }

  @Get('divisions')
  @ApiOperation({ summary: 'Get all divisions' })
  findDivisions() {
    return this.geoService.findDivisions();
  }

  @Get('areas')
  @ApiOperation({ summary: 'Get all areas' })
  findAreas() {
    return this.geoService.findAreas();
  }

  @Get('tree')
  @ApiOperation({ summary: 'Get full geo location tree' })
  findTree() {
    return this.geoService.findTree();
  }

  @Get(':id/children')
  @ApiOperation({ summary: 'Get children of a geo location' })
  findChildren(@Param('id', ParseUUIDPipe) id: string) {
    return this.geoService.findChildren(id);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a geo location by ID' })
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.geoService.findOne(id);
  }

  @Patch(':id')
  @Permissions({ module: 'geo-locations', action: 'update' })
  @UseGuards(GlobalAdminGuard)
  @ApiOperation({ summary: 'Update a geo location (admin)' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateGeoLocationDto,
  ) {
    return this.geoService.update(id, dto);
  }

  @Delete(':id')
  @Permissions({ module: 'geo-locations', action: 'delete' })
  @UseGuards(GlobalAdminGuard)
  @ApiOperation({ summary: 'Delete a geo location (admin)' })
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.geoService.remove(id);
  }
}
