import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsInt, Min, ValidateIf } from 'class-validator';
import { MAX_RELEASE_FILES } from '../../scanner/lib/release-plan';

export class SelectReleaseUnitDto {
  /** Position in the held attempt's stored unit list. Bounds are checked against that list. */
  @ValidateIf((dto: SelectReleaseUnitDto) => dto.unitIndex !== undefined || dto.unitIndexes === undefined)
  @Type(() => Number)
  @IsInt()
  @Min(0)
  unitIndex?: number;

  @ValidateIf((dto: SelectReleaseUnitDto) => dto.unitIndexes !== undefined)
  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(MAX_RELEASE_FILES)
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(0, { each: true })
  unitIndexes?: number[];
}
